// @effect-diagnostics nodeBuiltinImport:off - Effect's FileSystem cannot name files whose names are not UTF-8.
import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  VcsCheckpointLinkRemovalError,
  VcsCheckpointStorageError,
  VcsProcessExitError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsError,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type ReviewBranchCommitsInput,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type VcsInitInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsStatusInput,
  type VcsStatusResult,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import { isMissingExecutable } from "@t3tools/source-control-core/server/discovery";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { quoteGitPatchPath, unquoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import {
  acquireGitIndexLock,
  makeGitVcsDriverCore,
  PATCH_RENDER_PREFIX_ARGS,
  retryIndexPublish,
  splitNullSeparatedGitStdoutPaths,
} from "./GitVcsDriverCore.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import {
  IN_PROCESS_INDEX_DIFF_MAX_BYTES,
  IN_PROCESS_INDEX_MAX_BYTES,
  indexHasAdditionalEntries,
  indexHasFlaggedEntries,
} from "./gitIndexStat.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { WINDOWS_DEVICE_PATTERNS, windowsDeviceName } from "../windowsReservedNames.ts";
import { releaseIndexLock } from "./gitIndexLock.ts";
import { indexRefreshCreatedAt } from "./gitIndexRefreshCopy.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import type { PreparedCheckout } from "./worktreeCheckoutCache.ts";

const deviceFilePatterns = (device: string) => [device, `${device}.*`, `${device} .*`];
/** Whether `deviceFilePatterns` cover the name: what clean is not told to keep must be refused. */
const matchesDeviceFilePattern = (name: string) =>
  windowsDeviceName(name) !== null && /^[^ .]+(?: ?\..*)?$/.test(name);

const INDEX_COPY_PREFIX = "t3code-rewind-index-";
const STOPPED_INDEX_COPY = new RegExp(`^${INDEX_COPY_PREFIX}[A-Za-z0-9]{6}$`);
const STOPPED_INDEX_COPY_MIN_AGE_MS = 24 * 60 * 60 * 1000;

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number | null;
  readonly maxOutputBytes?: number;
  readonly appendTruncationMarker?: boolean;
  /** With appendTruncationMarker, line callbacks continue beyond the buffer cap for progress-only consumers. */
  readonly keepLineCallbacksAfterTruncation?: boolean;
  /** With appendTruncationMarker, ends Git at the cap instead of reading the rest; exits 0. */
  readonly stopAtOutputLimit?: boolean;
  readonly progress?: ExecuteGitProgress;
  /** Writes .git/config, which every worktree shares and Git locks without waiting. */
  readonly writesSharedConfig?: boolean;
  /** A push: the one command `RepositoryHooks` "approved-push" lets run the repository's hooks. */
  readonly pushes?: boolean;
  /** Background work the server could skip: on Linux the OOM killer takes it before agents. */
  readonly raisesOomScore?: boolean;
}

export interface ExecuteGitResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export class GitNothingToCommitError extends Schema.TaggedError<GitNothingToCommitError>()(
  "GitNothingToCommitError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Nothing to commit in ${this.operation} (${this.cwd}): ${this.detail}`;
  }
}

export interface GitStatusDetails {
  isRepo: boolean;
  sourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  hasOriginRemote: boolean;
  isDefaultBranch: boolean;
  branch: string | null;
  headSha?: string;
  upstreamRef: string | null;
  hasWorkingTreeChanges: boolean;
  workingTree: VcsStatusResult["workingTree"];
  branchChanges?: VcsStatusResult["branchChanges"];
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitLocalStatusOptions {
  readonly includeDivergence?: boolean;
  readonly includeBranchChanges?: boolean;
  /** Guards that act on a clean tree must not use the relaxed drive-mount check. */
  readonly fullStatCheck?: boolean;
}

export interface GitRemoteStatusDetails {
  isRepo: boolean;
  hasPrimaryRemote: boolean;
  defaultBranch: string | null;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitPreparedCommitContext {
  stagedSummary: string;
  stagedPatch: string;
}

export interface ExecuteGitProgress {
  readonly onStdoutLine?: (line: string) => Effect.Effect<void, never>;
  readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
    /** Run by a Git that one of this command's hooks started, not by the command itself. */
    nested: boolean;
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeProgress {
  /**
   * Runs uninterruptibly once the worktree exists; from then on the caller owns its cleanup.
   * For new-branch calls on Git supporting add --reason, cancellation before the claim removes what it made.
   */
  readonly onWorktreeClaimed?: (path: string, branch: string) => Effect.Effect<void, never>;
  /** Runs uninterruptibly once this call has made the new branch, before the checkout starts. */
  readonly onBranchCreated?: () => Effect.Effect<void, never>;
  readonly onCheckoutProgress?: (input: {
    percent: number;
    completed: number;
    total: number;
  }) => Effect.Effect<void, never>;
  readonly onSubmodulesStarted?: () => Effect.Effect<void, never>;
  readonly onSubmodulesDisabled?: (input: {
    source: "settings" | "t3.json";
  }) => Effect.Effect<void, never>;
  readonly onSubmoduleLine?: (line: string) => Effect.Effect<void, never>;
  readonly onSubmodulesFinished?: (input: {
    ok: boolean;
    detail: string | null;
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeOptions {
  readonly progress?: CreateWorktreeProgress;
  /** Null or omitted defers to the checkout's t3.json. */
  readonly submodules?: WorktreeSubmodules | null;
  readonly worktreesDirectory?: string;
  /** Clone the checkout from the macOS worktree checkout cache. */
  readonly fastCheckout?: boolean;
  /**
   * The caller writes the index right away, so finish the index refresh before returning instead
   * of swapping it in later under index.lock.
   */
  readonly refreshIndexBeforeReturning?: boolean;
  /** From `prepareWorktreeCheckout`; its scope must stay open until the worktree exists. */
  readonly preparedCheckout?: PreparedCheckout | undefined;
  /**
   * For a caller that may ask again after its server was killed. When the new branch is taken by
   * what this owner's earlier creation left, that stays untouched and the worktree gets the next
   * free branch name, which the result carries.
   */
  readonly retryableBy?: {
    readonly id: string;
    readonly onLeftover: (leftover: InterruptedWorktree) => Effect.Effect<void>;
  };
  /** Repeat it on a retry: a checkout that this launch made and whose hook failed is used again. */
  readonly launchId?: string;
  /** Whether somebody else works in that checkout by now, so the retry must leave it alone. */
  readonly checkoutIsTaken?: (worktreePath: string) => Effect.Effect<boolean>;
}

/** What a killed server left of a worktree creation. */
export interface InterruptedWorktree {
  readonly branch: string;
  readonly worktreePath: string;
}

export interface GitCommitProgress {
  readonly onOutputLine?: (input: {
    stream: "stdout" | "stderr";
    text: string;
  }) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface GitCommitOptions {
  readonly timeoutMs?: number;
  readonly progress?: GitCommitProgress;
  /** Fails, committing and staging nothing, when the checkout is on another branch. */
  readonly expectedBranch?: string;
  readonly stage?: {
    readonly filePaths?: readonly string[];
    /** The caller has not run `prepareCommitContext`, so an empty result must keep the index. */
    readonly unverified?: boolean;
  };
}

export interface GitDeleteLocalBranchInput {
  readonly cwd: string;
  readonly refName: string;
  readonly force?: boolean;
}

export interface GitPushResult {
  status: "pushed" | "skipped_up_to_date";
  branch: string;
  upstreamBranch?: string | undefined;
  /** Set when `upstreamBranch` is on a configured push remote instead of the tracked upstream. */
  pushRemote?: string | undefined;
  setUpstream?: boolean | undefined;
}

export interface GitPushTarget {
  remoteName: string;
  branchName: string;
  /** The tracked upstream is current, yet pushes go to this configured push remote. */
  viaPushRemote: boolean;
}

export interface GitRangeContext {
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
}

export interface GitRenameBranchInput {
  exactName?: boolean;
  cwd: string;
  oldBranch: string;
  newBranch: string;
}

export interface GitRenameBranchResult {
  branch: string;
}

const isGitCommandError = Schema.is(GitCommandError);

/**
 * SSH answered and refused this machine, so it will again, unlike a host it could not reach. Only
 * a refusal justifies moving a remote to HTTPS for good.
 */
export const isSshRejection = (error: unknown) =>
  isGitCommandError(error) &&
  (error.reason === "authentication_failed" || error.reason === "host_key_unverified");

export interface GitFetchRefInput {
  cwd: string;
  /** A ref on the primary remote, or on `remoteName`, such as a host's change request head ref. */
  ref: string;
  /** A configured remote, or a URL to fetch from without one. */
  remoteName?: string;
  /** Fails rather than ask for a password, passphrase or host key, for a caller with a fallback. */
  neverPrompts?: boolean;
}

export interface GitResolveCommitInput {
  cwd: string;
  revision: string;
}

export interface GitResolveCommitResult {
  commitSha: string;
}

export interface GitRefreshCheckedOutBranchInput {
  cwd: string;
  targetCommit: string;
  /** Branch the caller expects checked out; another branch switched in meanwhile is left alone. */
  branch?: string | undefined;
  /** Pre-fetch upstream commit; resetting away is safe only if HEAD stayed here. */
  resetWhenHeadCommit?: string | null | undefined;
}

export interface GitRefreshCheckedOutBranchResult {
  headCommit: string;
  moved: boolean;
  onTarget: boolean;
  /** The refresh took HEAD off its branch and could not put it back. */
  detachedHead?: true;
}

export interface GitEnsureRemoteInput {
  cwd: string;
  preferredName: string;
  url: string;
}

export interface GitFetchRemoteBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
  localBranch: string;
}

export interface GitFetchRemoteTrackingBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitFetchRemoteInput {
  cwd: string;
  remoteName: string;
  refName?: string;
}

export interface GitRemoteExistsInput {
  cwd: string;
  remoteName: string;
}

export interface GitRemoteBranchExistsInput extends GitRemoteExistsInput {
  refName: string;
}

export interface GitResolveRemoteTrackingCommitInput {
  cwd: string;
  refName: string;
  fallbackRemoteName: string;
}

export interface GitResolveRemoteTrackingCommitResult {
  commitSha: string;
  remoteRefName: string;
}

export interface GitFetchWorktreeBaseCommitInput {
  cwd: string;
  refName: string;
}

export interface GitCreateBranchInput {
  readonly cwd: string;
  readonly branch: string;
  readonly startPoint: string;
}

export interface GitWriteConfigValueInput {
  readonly cwd: string;
  readonly key: string;
  readonly value: string;
}

export interface GitWorktreeBaseRemote {
  remoteName: string;
  branchName: string;
}

export interface GitSetBranchUpstreamInput {
  cwd: string;
  branch: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitRemoteStatusOptions {
  readonly refreshUpstream?: boolean;
  /** False skips the base-branch lookups and reports `aheadOfDefaultCount`, and `aheadCount` without an upstream, as 0. */
  readonly includeAheadOfDefault?: boolean;
  /** Fail if Git cannot compare a tracked branch, so a failed read cannot suppress a push. */
  readonly requireUpstreamDivergence?: boolean;
}

/**
 * Set by a one-time reader, such as the startup automatic pull, that has no later poll to see a
 * slow status fetch land. Its status read waits for a running fetch instead of using the last
 * fetched references after five seconds. The fetch keeps its own safety limit.
 */
export const AwaitStatusFetch = Context.Reference<boolean>("t3/vcs/AwaitStatusFetch", {
  defaultValue: () => false,
});

/**
 * The hooks Git would run for a push from a checkout, and a digest of what the named files hold.
 * What those files go on to run is not part of it.
 */
export interface PushHooks {
  /**
   * The files the digest covers: each hook file Git starts and, where that is the shim husky 9
   * and Vite+ install, the runner `h` beside it and the script of the hook's name one directory up.
   */
  readonly files: ReadonlyArray<string>;
  /** The hooks Git's configuration defines for a push (`hook.<name>.command`), which Git 2.54 runs too. */
  readonly commands: ReadonlyArray<{ readonly name: string; readonly command: string }>;
  /**
   * Changes when one of `files` is added, removed, moved or edited, or one of `commands` changes
   * or is started at another point of the push.
   */
  readonly digest: string;
}

export class BranchHeldByWorktreeError extends Schema.TaggedError<BranchHeldByWorktreeError>()(
  "BranchHeldByWorktreeError",
  {
    branch: Schema.String,
    worktreePath: Schema.String,
    /** Set when that worktree can be reached: how to take the branch back from it. */
    reachable: Schema.optional(
      Schema.Struct({
        repositoryPath: Schema.String,
        /** Where the branch is wanted; null when something is there, as Git would move into it, or the holder is the main checkout. */
        moveTo: Schema.NullOr(Schema.String),
      }),
    ),
  },
) {
  override get message(): string {
    if (this.reachable !== undefined) {
      const { repositoryPath, moveTo } = this.reachable;
      const free = `git -C "${this.worktreePath}" switch --detach`;
      return `Branch '${this.branch}' is checked out in the worktree at "${this.worktreePath}", not in this thread's folder. ${
        moveTo === null
          ? `Commit the changes there, then free the branch and try again: ${free}`
          : `If you moved the thread's worktree there, move it back and try again: git -C "${repositoryPath}" worktree move "${this.worktreePath}" "${moveTo}". If it cannot be moved, as between drives, commit the changes there, then free the branch and try again: ${free}`
      }`;
    }
    return `Branch '${this.branch}' is still checked out in the worktree at "${this.worktreePath}". If that folder is on a drive that is away, reconnect the drive and try again. If the folder was deleted, run: git worktree remove "${this.worktreePath}"`;
  }
}

/** A push was about to run hooks other than the ones approved; `hooks` is what would run now. */
export class PushHooksUnapprovedError extends Schema.TaggedError<PushHooksUnapprovedError>()(
  "PushHooksUnapprovedError",
  {
    files: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
    digest: Schema.String,
  },
) {
  override get message(): string {
    return "The repository's push hooks are not the ones that were approved.";
  }
}

/**
 * Which repository hooks Git runs for the calling work. "approved-push" runs them for the push
 * alone, while they are what `digest` was taken from (null: none approved): the driver reads them
 * again as its last step before starting that push and lets it start those and no other.
 * Everything else runs with hooks off: no hooks directory and no configured hook.
 */
export type RepositoryHooksPolicy =
  | { readonly _tag: "all" }
  | { readonly _tag: "none" }
  | { readonly _tag: "approved-push"; readonly digest: string | null };

export const RepositoryHooks = Context.Reference<RepositoryHooksPolicy>("t3/vcs/RepositoryHooks", {
  defaultValue: () => ({ _tag: "all" }),
});

/**
 * Both directories of a worktree whose Git directory Git cannot find from it. Commands run in
 * `workTree` name them, which leaves its `.git` as it is.
 */
export const NamedRepository = Context.Reference<{
  readonly workTree: string;
  readonly gitDir: string;
} | null>("t3/vcs/NamedRepository", {
  defaultValue: () => null,
});

export const BackgroundGitWork = VcsProcess.BackgroundGitWork;

export interface SavedWorktreeHead {
  readonly savedRef: string;
  /** What to check out: the branch, or `savedRef` for a detached HEAD or a branch since deleted. */
  readonly refName: string;
}

export class GitVcsDriver extends Context.Service<
  GitVcsDriver,
  {
    readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
    readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, GitCommandError>;
    readonly readNonDefaultBranch: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
    readonly readCurrentBranch: (cwd: string) => Effect.Effect<string | null, GitCommandError>;
    readonly statusDetails: (cwd: string) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsLocal: (
      cwd: string,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsRemote: (
      cwd: string,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<GitRemoteStatusDetails, GitCommandError>;
    /** Refs used by an explicit refresh and its branch-picker digest. */
    readonly readStatusRefreshRefs: (cwd: string) => Effect.Effect<string | null>;
    readonly readStatusPoll: (
      cwd: string,
      branch: string | null,
      refreshUpstream: boolean,
    ) => Effect.Effect<{
      readonly inputStamp: string;
      readonly inputStampAfterLookup: Effect.Effect<string | null>;
      readonly details: GitRemoteStatusDetails;
      /** Changes whenever the repository's refs may have moved, including by a background fetch. */
      readonly refsGeneration: number;
    } | null>;
    /** Branch-picker digest input, including worktree paths. */
    readonly readRefSnapshot: (cwd: string, refs?: string) => Effect.Effect<string | null>;
    readonly prepareCommitContext: (
      cwd: string,
      filePaths?: readonly string[],
      options?: { readonly includePatch?: boolean },
    ) => Effect.Effect<GitPreparedCommitContext | null, GitCommandError>;
    readonly commit: (
      cwd: string,
      subject: string,
      body: string,
      options?: GitCommitOptions,
    ) => Effect.Effect<
      {
        commitSha: string;
        /** Git recorded the commit, but the real index still holds the pre-commit selection. */
        indexSyncFailed?: boolean;
      },
      GitCommandError | GitNothingToCommitError
    >;
    readonly pushCurrentBranch: (
      cwd: string,
      fallbackBranch: string | null,
      options?: {
        readonly remoteName?: string | null;
        /** Fails, pushing nothing, when the checkout is on another branch. */
        readonly expectedBranch?: string | undefined;
      },
    ) => Effect.Effect<GitPushResult, GitCommandError>;
    /** The hooks a push from `cwd` would run now; null when it would run none. */
    readonly pushHooks: (cwd: string) => Effect.Effect<PushHooks | null, GitCommandError>;
    /** Where `pushCurrentBranch` would push the checked-out branch; null with no remote or when Git picks. */
    readonly resolvePushTarget: (
      cwd: string,
      current: { readonly branch: string; readonly hasUpstream: boolean },
    ) => Effect.Effect<GitPushTarget | null, GitCommandError>;
    readonly readRangeContext: (
      cwd: string,
      baseRef: string,
    ) => Effect.Effect<GitRangeContext, GitCommandError>;
    readonly getReviewBranchCommits: (
      input: ReviewBranchCommitsInput,
    ) => Effect.Effect<ReviewBranchCommitsResult, GitCommandError>;
    readonly getReviewDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, GitCommandError>;
    readonly getReviewDiffFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult, GitCommandError>;
    readonly readConfigValue: (
      cwd: string,
      key: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    /**
     * The branch, named as on the host, that T3 recorded `branch` was cut from. Null when none
     * was recorded.
     */
    readonly readBranchBase: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveBranchName: (
      cwd: string,
      refName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    /** A pull nobody asked for turns `autostash` off, so it refuses rather than stashes edits. */
    readonly pullCurrentBranch: (
      cwd: string,
      options?: { readonly autostash?: false },
    ) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    /**
     * Starts cloning the cached checkout nearest `refName`, so a caller that must first fetch the
     * worktree's commit has the files by then. Returns at once, and closing the scope deletes a
     * clone no worktree took. Clones nothing when the worktrees folder is on another volume, where
     * no worktree could take it. The commit itself is still only read by `createWorktree`.
     */
    readonly prepareWorktreeCheckout: (
      cwd: string,
      refName: string,
      options?: Pick<CreateWorktreeOptions, "worktreesDirectory">,
    ) => Effect.Effect<PreparedCheckout, never, Scope.Scope>;
    /**
     * Checks out a worktree's submodules as worktree creation does, honoring the same setting.
     * Best effort: a failure is logged and leaves them incomplete.
     */
    readonly updateWorktreeSubmodules: (
      worktreePath: string,
      options?: Pick<CreateWorktreeOptions, "progress" | "submodules">,
    ) => Effect.Effect<void>;
    /** Deletes the macOS worktree checkout cache in the background. */
    readonly clearWorktreeCheckoutCache: Effect.Effect<void>;
    /** Force-updates local `branch` to the primary remote's `ref`. */
    readonly fetchRefIntoBranch: (
      input: GitFetchRefInput & { readonly branch: string },
    ) => Effect.Effect<void, GitCommandError>;
    readonly fetchRefCommit: (
      input: GitFetchRefInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    /**
     * Whether `commitSha` is in the repository, fetching the configured remotes' branches when
     * it is not. Never prompts, moves no local branch, and reads an unreachable remote as not
     * having it. `timeout` is shared by the remotes, so one that hangs leaves time for the rest;
     * `timed-out` means one that ran out of it could still have the commit.
     */
    readonly ensureCommit: (input: {
      readonly cwd: string;
      readonly commitSha: string;
      readonly timeout: Duration.Duration;
    }) => Effect.Effect<"present" | "missing" | "timed-out", GitCommandError>;
    readonly resolveCommit: (
      input: GitResolveCommitInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    readonly refreshCheckedOutBranch: (
      input: GitRefreshCheckedOutBranchInput,
    ) => Effect.Effect<GitRefreshCheckedOutBranchResult, GitCommandError>;
    readonly ensureRemote: (input: GitEnsureRemoteInput) => Effect.Effect<string, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly fetchRemote: (input: GitFetchRemoteInput) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: GitRemoteExistsInput) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (
      input: GitRemoteBranchExistsInput,
    ) => Effect.Effect<boolean, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (
      input: GitResolveRemoteTrackingCommitInput,
    ) => Effect.Effect<GitResolveRemoteTrackingCommitResult, GitCommandError>;
    readonly resolveWorktreeBaseRemote: (
      input: GitFetchWorktreeBaseCommitInput,
    ) => Effect.Effect<GitWorktreeBaseRemote | null, GitCommandError>;
    /**
     * Fetches the configured upstream, explicit remote ref, or origin; null uses the local base.
     * A caller that already ran `resolveWorktreeBaseRemote` passes its result as `remote`.
     */
    readonly fetchWorktreeBaseCommit: (
      input: GitFetchWorktreeBaseCommitInput & { readonly remote?: GitWorktreeBaseRemote },
    ) => Effect.Effect<GitResolveRemoteTrackingCommitResult | null, GitCommandError>;
    readonly fetchRemoteBranch: (
      input: GitFetchRemoteBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly fetchRemoteTrackingBranch: (
      input: GitFetchRemoteTrackingBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly setBranchUpstream: (
      input: GitSetBranchUpstreamInput,
    ) => Effect.Effect<void, GitCommandError>;
    /** Tracks the start point like `git branch` does. */
    readonly createBranch: (input: GitCreateBranchInput) => Effect.Effect<void, GitCommandError>;
    readonly writeConfigValue: (
      input: GitWriteConfigValueInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput & { readonly allowUntracked?: boolean },
    ) => Effect.Effect<void, GitCommandError>;
    /**
     * Forgets the worktree at `path` when its folder is missing or empty. With `branch`, fails when
     * another worktree still holds that branch, even one whose folder is missing: it may be on a
     * drive that is away, and its registration holds what was staged there.
     */
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
      readonly path: string;
      readonly branch?: string;
    }) => Effect.Effect<void, GitCommandError | BranchHeldByWorktreeError>;
    /**
     * Records what the worktree at `path` has checked out, then runs `removal`, for a thread that
     * can resume there. `branch` is the one it would come back on, so that needs no record.
     */
    readonly removeKeepingHead: <A, E, R>(
      input: { readonly path: string; readonly branch: string | null },
      removal: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | GitCommandError, R>;
    readonly findSavedWorktreeHead: (input: {
      readonly cwd: string;
      readonly path: string;
    }) => Effect.Effect<SavedWorktreeHead | null, GitCommandError>;
    readonly forgetWorktreeHead: (input: {
      readonly cwd: string;
      readonly saved: SavedWorktreeHead;
    }) => Effect.Effect<void, GitCommandError>;
    /** `include` skips registrations before their per-worktree Git probe. */
    readonly listWorktreePaths: (
      cwd: string,
      include?: (worktree: string) => boolean,
    ) => Effect.Effect<string[], GitCommandError>;
    /** The checkout holding this local branch, "" when free, null when Git cannot tell. */
    readonly readBranchWorktree: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly deleteLocalBranch: (
      input: GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly renameBranch: (
      input: GitRenameBranchInput,
    ) => Effect.Effect<GitRenameBranchResult, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput & { readonly startPoint?: string },
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly initRepo: (input: VcsInitInput) => Effect.Effect<void, GitCommandError>;
    /** Drops cached refs after something outside this driver changed them, such as a clone into `cwd`. */
    readonly invalidateRefs: (cwd: string) => Effect.Effect<void>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
  }
>()("t3/vcs/GitVcsDriver") {}

const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const FLAGGED_INDEX_ENTRIES_MAX_BYTES = 1024 * 1024;
const CHECKPOINT_RECOVERY_MAX_CANDIDATES = 64;
/** An ignored folder in the way of a restored file is copied up to this size, or the restore fails. */
const REPLACED_FOLDER_MAX_ENTRIES = 2_000;
const CHECKPOINT_RECOVERY_TIMEOUT = "5 seconds";
const CHECKPOINT_PREPARATION_TIMEOUT_MS = 5 * 60_000;
const STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS = 60 * 60_000;
const CHECKPOINT_PREPARATION_PREFIX = "t3-checkpoint-prep-";
const CHECKPOINT_PREPARATION_ENTRIES = new Set(["index", "index.lock", "worktree"]);
const CHECKPOINT_INDEX_PREFIX = "t3-checkpoint-index-t";
const parseCheckpointIndexCreatedAt = (name: string): number | null => {
  if (!name.startsWith(CHECKPOINT_INDEX_PREFIX)) return null;
  const rest = name.slice(CHECKPOINT_INDEX_PREFIX.length);
  const dash = rest.indexOf("-");
  if (dash <= 0) return null;
  const raw = rest.slice(0, dash);
  if (!/^\d+$/.test(raw)) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) ? ms : null;
};
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
const isTransientRemovalError = (error: PlatformError.PlatformError) =>
  error.reason._tag === "Busy" ||
  error.reason._tag === "PermissionDenied" ||
  // Effect reports ENOTEMPTY as Unknown.
  (error.reason.cause as NodeJS.ErrnoException | undefined)?.code === "ENOTEMPTY";
// Reflog subjects that only point a ref at an existing commit. Anything else counts as creating
// one, so an unknown subject keeps its commit attributed.
const REF_MOVE_REFLOG_SUBJECT =
  /^(?:$|(?:checkout|reset|branch|clone|fetch)\b|[^:]*\((?:start|finish|abort|reset)\): |(?:merge|pull|rebase|cherry-pick)\b[^()]*: fast-forward$)/i;

function parseCheckpointReflogEntry(line: string) {
  const [commit = "", selector = "", ...subject] = line.split(" ");
  return {
    commit,
    fetched: selector.startsWith("refs/remotes/"),
    subject: subject.join(" "),
  };
}

function isLocalReflogCreation(entry: ReturnType<typeof parseCheckpointReflogEntry>) {
  return !entry.fetched && !REF_MOVE_REFLOG_SUBJECT.test(entry.subject);
}

const nowFreshness = Effect.fn("GitVcsDriver.nowFreshness")(function* () {
  const now = yield* DateTime.now;
  return {
    source: "live-local" as const,
    observedAt: now,
    expiresAt: Option.none(),
  };
});

function chunkPathsForGitCheckIgnore(relativePaths: ReadonlyArray<string>): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;

  for (const relativePath of relativePaths) {
    const relativePathBytes = Buffer.byteLength(relativePath) + 1;
    if (chunk.length > 0 && chunkBytes + relativePathBytes > GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }

    chunk.push(relativePath);
    chunkBytes += relativePathBytes;

    if (chunkBytes >= GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

function parseGitRemoteVerboseOutput(
  output: string,
): Map<string, { url?: string; pushUrl?: string }> {
  const remotes = new Map<string, { url?: string; pushUrl?: string }>();
  for (const line of output.split(/\r?\n/)) {
    // Git uses a tab before the URL and one space before the direction; both can occur in URLs.
    // Partial clones append the promisor filter, e.g. `(fetch) [blob:none]`.
    const match = /^([^\t]+)\t(.+) \((fetch|push)\)(?:\s+\[[^\]]+\])?$/.exec(line);
    if (!match) {
      continue;
    }

    const name = match[1];
    const url = match[2];
    const direction = match[3];
    if (!name || !url || !direction) {
      continue;
    }
    const remote = remotes.get(name) ?? {};
    if (direction === "fetch") {
      remote.url = url;
    } else {
      remote.pushUrl = url;
    }
    remotes.set(name, remote);
  }
  return remotes;
}

// Trace output and deprecation warnings can precede Git's own message, so check every line.
const hasStderrLine = (stderr: string, prefixes: ReadonlyArray<string>) =>
  stderr.split("\n").some((line) => prefixes.some((prefix) => line.startsWith(prefix)));

/** Operation of the error raised when Git cannot say whether a cwd is a work tree. */
export const WORK_TREE_PROBE_OPERATION = "GitVcsDriver.probeWorkTree";

const gitCommand = Effect.fn("GitVcsDriver.gitCommand")(
  (
    process: VcsProcess.VcsProcess["Service"],
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly stdin?: string;
      readonly onSpawn?: () => void;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly outputMode?: VcsProcess.VcsProcessInput["outputMode"];
      readonly appendTruncationMarker?: boolean;
      readonly classifyFailure?: VcsProcess.VcsProcessInput["classifyFailure"];
    },
  ) =>
    process.run({
      operation,
      command: "git",
      args: ["-C", cwd, ...args],
      cwd,
      spawnCwd: globalThis.process.cwd(),
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options?.onSpawn !== undefined ? { onSpawn: options.onSpawn } : {}),
      ...(options?.onStdoutChunk !== undefined ? { onStdoutChunk: options.onStdoutChunk } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
      ...(options?.allowNonZeroExit !== undefined
        ? { allowNonZeroExit: options.allowNonZeroExit }
        : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options?.outputMode !== undefined ? { outputMode: options.outputMode } : {}),
      ...(options?.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: options.appendTruncationMarker }
        : {}),
      ...(options?.classifyFailure !== undefined
        ? { classifyFailure: options.classifyFailure }
        : {}),
    }),
);

const HEAD_MOVES_SCAN_LIMIT = 512;
const HEAD_MARK_TRAILER = "T3-Head-Moved-At";
const HEAD_MARK_TRAILER_PATTERN = new RegExp(`^${HEAD_MARK_TRAILER}: (\\d+) (\\d+)$`, "m");
const CAPTURED_AT_TRAILER = "T3-Captured-At";
const CAPTURED_AT_TRAILER_PATTERN = new RegExp(`^${CAPTURED_AT_TRAILER}: (\\d+)$`, "m");
const EXTERNAL_IGNORE_TRAILER = "T3-External-Ignore";
const EXTERNAL_IGNORE_PATTERN = /^T3-External-Ignore: ([a-f0-9]{64}|unknown)$/m;
const EXTERNAL_IGNORE_MAX_BYTES = 512 * 1024;

// The commit timestamp only has seconds, too coarse to distinguish links made around capture.
const checkpointMessage = (
  ref: string,
  capturedAt: number,
  headMark: string | undefined,
  externalIgnore: string | null,
) =>
  `t3 checkpoint ref=${ref}\n\n${CAPTURED_AT_TRAILER}: ${capturedAt}${
    headMark === undefined ? "" : `\n${HEAD_MARK_TRAILER}: ${headMark}`
  }\n${EXTERNAL_IGNORE_TRAILER}: ${externalIgnore ?? "unknown"}`;

// Parses "git version 2.34.1" or "git version 2.45.1.windows.1".
const gitSupportsRemergeDiff = (versionOutput: string): boolean => {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 36);
};

const GIT_PATH_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};
/** The bytes of a path Git printed under core.quotePath=true, one per character. */
const gitPathBytes = (quoted: string) =>
  quoted.startsWith('"')
    ? quoted
        .slice(1, -1)
        .replace(/\\([0-7]{3}|.)/g, (_, escape: string) =>
          escape.length === 3
            ? String.fromCharCode(Number.parseInt(escape, 8))
            : (GIT_PATH_ESCAPES[escape] ?? escape),
        )
    : quoted;

/** Folds as Git's core.ignorecase does, which covers ASCII letters only. */
const foldAsciiCase = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

export const makeVcsDriverShape = Effect.fn("makeGitVcsDriverShape")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  // Returns stdout, or null when there is no work tree. A non-repository exits 128 like a broken
  // one, so only Git's message (pinned to the C locale) or a missing cwd tells them apart.
  const probeWorkTree = Effect.fn("GitVcsDriver.probeWorkTree")(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    maxOutputBytes: number,
  ) {
    const result = yield* gitCommand(vcsProcess, operation, cwd, args, {
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
      maxOutputBytes,
    }).pipe(Effect.catchIf(isMissingExecutable, () => Effect.succeed(null)));
    if (result === null) return null;
    if (result.exitCode === 0) return result.stdout;
    // Git before 2.38 answers "false" for a bare repo, then fails on --show-toplevel.
    // Match line prefixes only: a path inside a diagnostic may contain the same words.
    if (
      result.stdout.startsWith("false") ||
      hasStderrLine(result.stderr, [
        "fatal: not a git repository",
        "fatal: cannot use bare repository",
      ]) ||
      !(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))
    ) {
      return null;
    }
    return yield* new VcsProcessExitError({
      operation: WORK_TREE_PROBE_OPERATION,
      command: "git rev-parse",
      cwd,
      exitCode: result.exitCode,
      detail: result.stderr.trim() || "git rev-parse failed",
    });
  });

  // Shares detectRepository's answer, so a work tree Git redirects elsewhere fails here too.
  const isInsideWorkTree: VcsDriver.VcsDriver["Service"]["isInsideWorkTree"] = (cwd) =>
    detectRepository(cwd).pipe(Effect.map((repository) => repository !== null));

  const execute: VcsDriver.VcsDriver["Service"]["execute"] = (input) =>
    gitCommand(vcsProcess, input.operation, input.cwd, input.args, {
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
      ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.allowNonZeroExit !== undefined ? { allowNonZeroExit: input.allowNonZeroExit } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      ...(input.outputMode !== undefined ? { outputMode: input.outputMode } : {}),
      ...(input.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: input.appendTruncationMarker }
        : {}),
    });

  // --diff-merges=remerge needs Git 2.36.
  let remergeDiffSupported: boolean | undefined;
  const supportsRemergeDiff = Effect.fn("GitVcsDriver.supportsRemergeDiff")(function* (
    cwd: string,
  ) {
    if (remergeDiffSupported === undefined) {
      const version = yield* execute({
        operation: "GitVcsDriver.version",
        cwd,
        args: ["version"],
      }).pipe(Effect.option);
      if (Option.isNone(version)) return false;
      remergeDiffSupported = gitSupportsRemergeDiff(version.value.stdout);
    }
    return remergeDiffSupported;
  });

  const detectRepository: VcsDriver.VcsDriver["Service"]["detectRepository"] = Effect.fn(
    "detectRepository",
  )(function* (cwd) {
    // One spawn answers all three; outside a work tree it exits non-zero or prints "false".
    const stdout = yield* probeWorkTree(
      "GitVcsDriver.detectRepository",
      cwd,
      ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"],
      16_384,
    );
    if (stdout === null) return null;
    const lines = stdout.replace(/\n$/, "").split("\n");
    if (lines[0]?.trim() !== "true") {
      const gitDir = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository", cwd, [
        "rev-parse",
        "--absolute-git-dir",
      ]);
      const metadata = gitDir.stdout.replace(/\n$/, "");
      const metadataReal = yield* fileSystem
        .realPath(metadata)
        .pipe(Effect.orElseSucceed(() => metadata));
      const cwdReal = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
      const relative = path.relative(metadataReal, cwdReal);
      if (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      ) {
        return null;
      }
      return yield* new VcsRepositoryDetectionError({
        operation: "GitVcsDriver.detectRepository",
        cwd,
        detail: `Git's work tree for this repository is ${lines[1] ? `"${path.normalize(lines[1])}"` : "another folder"}, not this one. Correct or remove the core.worktree setting in the repository's Git config, then try again.`,
      });
    }
    // A newline inside a path breaks the line framing; ask for each path on its own.
    if (lines.length !== 3) {
      const root = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository", cwd, [
        "rev-parse",
        "--show-toplevel",
      ]);
      const gitCommonDir = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository", cwd, [
        "rev-parse",
        "--git-common-dir",
      ]).pipe(Effect.orElseSucceed(() => null));
      return {
        kind: "git" as const,
        rootPath: root.stdout.replace(/\n$/, ""),
        metadataPath: gitCommonDir?.stdout.replace(/\n$/, "") || null,
        freshness: yield* nowFreshness(),
      };
    }

    return {
      kind: "git" as const,
      rootPath: lines[1]!,
      metadataPath: lines[2] || null,
      freshness: yield* nowFreshness(),
    };
  });

  const listWorkspaceFiles: VcsDriver.VcsDriver["Service"]["listWorkspaceFiles"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.listWorkspaceFiles",
      cwd,
      [
        ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.gen(function* () {
              const freshness = yield* nowFreshness();
              return {
                paths: splitNullSeparatedGitStdoutPaths(result),
                truncated: result.stdoutTruncated,
                freshness,
              };
            })
          : Effect.fail(
              new VcsProcessExitError({
                operation: "GitVcsDriver.listWorkspaceFiles",
                command: "git ls-files",
                cwd,
                exitCode: result.exitCode,
                detail: result.stderr.trim() || "git ls-files failed",
              }),
            ),
      ),
    );

  const listRemotes: VcsDriver.VcsDriver["Service"]["listRemotes"] = Effect.fn("listRemotes")(
    function* (cwd) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.listRemotes",
        cwd,
        ["remote", "-v"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
      );

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.listRemotes",
          command: "git remote -v",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git remote -v failed",
        });
      }

      const parsed = parseGitRemoteVerboseOutput(result.stdout);
      const remotes = Array.from(parsed.entries()).flatMap(([name, remote]) => {
        if (!remote.url) {
          return [];
        }
        return [
          {
            name,
            url: remote.url,
            pushUrl: remote.pushUrl ? Option.some(remote.pushUrl) : Option.none(),
            isPrimary: name === "origin",
          },
        ];
      });

      return {
        remotes,
        freshness: yield* nowFreshness(),
      };
    },
  );

  const filterIgnoredPaths: VcsDriver.VcsDriver["Service"]["filterIgnoredPaths"] = Effect.fn(
    "filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) {
      return relativePaths;
    }

    const ignoredPaths = new Set<string>();
    // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
    const chunks = chunkPathsForGitCheckIgnore(
      relativePaths.map((relativePath) => `./${relativePath}`),
    );

    for (const chunk of chunks) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.filterIgnoredPaths",
        cwd,
        [
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "check-ignore",
          "--no-index",
          "-z",
          "--stdin",
        ],
        {
          stdin: `${chunk.join("\0")}\0`,
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.filterIgnoredPaths",
          command: "git check-ignore",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git check-ignore failed",
        });
      }

      for (const ignoredPath of splitNullSeparatedGitStdoutPaths(result)) {
        ignoredPaths.add(ignoredPath.slice(2));
      }
    }

    if (ignoredPaths.size === 0) {
      return relativePaths;
    }

    return relativePaths.filter((relativePath) => !ignoredPaths.has(relativePath));
  });

  const initRepository: VcsDriver.VcsDriver["Service"]["initRepository"] = (input) =>
    gitCommand(vcsProcess, "GitVcsDriver.initRepository", input.cwd, ["init"], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(Effect.asVoid);

  const resolveHeadCommit = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  const hasHeadCommit = (cwd: string, env?: NodeJS.ProcessEnv) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "HEAD"],
      allowNonZeroExit: true,
      ...(env !== undefined ? { env } : {}),
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveCheckpointCommit = (cwd: string, checkpointRef: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
      env: { LC_ALL: "C" },
      allowNonZeroExit: true,
    }).pipe(
      Effect.flatMap((result) => {
        // --quiet reports an absent ref as exit 1 with no error; an unreadable object also exits 1
        // but reports an error line.
        if (result.exitCode === 1 && !hasStderrLine(result.stderr, ["error:", "fatal:"])) {
          return Effect.succeed(null);
        }
        if (result.exitCode !== 0) {
          return Effect.fail(
            new VcsProcessExitError({
              operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
              command: "git rev-parse",
              cwd,
              exitCode: result.exitCode,
              detail: result.stderr.trim() || "git rev-parse failed",
            }),
          );
        }
        const commit = result.stdout.trim();
        return Effect.succeed(commit.length > 0 ? commit : null);
      }),
    );

  // Git reports relative paths from the physical cwd, which can differ from a symlink.
  const resolveGitCommonDir = Effect.fn("GitVcsDriver.resolveGitCommonDir")(function* (
    cwd: string,
  ) {
    const result = yield* execute({
      operation: "GitVcsDriver.checkpoints.resolveGitCommonDir",
      cwd,
      args: ["rev-parse", "--git-common-dir"],
    });
    const gitCommonDir = result.stdout.replace(/\n$/, "");
    if (path.isAbsolute(gitCommonDir)) return gitCommonDir;
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    return path.resolve(physicalCwd, gitCommonDir);
  });

  // --verify prints HEAD after the paths; --quiet leaves only paths for an unborn HEAD.
  const resolveCaptureRepository = Effect.fn("GitVcsDriver.resolveCaptureRepository")(function* (
    cwd: string,
    operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
  ) {
    const result = yield* execute({
      operation,
      cwd,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--git-path",
        "index",
        "--show-toplevel",
        "--show-prefix",
        "--verify",
        "--quiet",
        "HEAD",
      ],
      allowNonZeroExit: true,
    });
    const headExists = result.exitCode === 0;
    const headChecked = headExists || result.exitCode === 1;
    const lines = result.stdout.split("\n");
    const [gitCommonDir = "", indexPath = "", topLevel = "", prefix = "", head = ""] = lines;
    if (headChecked && lines.length === (headExists ? 6 : 5) && lines.at(-1) === "") {
      return {
        gitCommonDir,
        indexPath,
        topLevel,
        prefix,
        headExists,
        head: headExists ? head : undefined,
      };
    }
    // Git before 2.31 echoes --path-format, and a path containing a newline spans lines.
    // Separate commands read the paths as before and report a failure the same way.
    const fallbackCommonDir = yield* resolveGitCommonDir(cwd);
    const prefixResult = yield* execute({
      operation,
      cwd,
      args: ["rev-parse", "--show-prefix"],
    });
    return {
      gitCommonDir: fallbackCommonDir,
      indexPath: undefined,
      topLevel: undefined,
      prefix: prefixResult.stdout.replace(/\n$/, ""),
      headExists: headChecked ? headExists : yield* hasHeadCommit(cwd),
      head: undefined,
    };
  });

  // Git can still find populated submodules in the index when .gitmodules is missing on disk.
  const hasGitlinks = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasGitlinks",
      cwd,
      args: ["ls-files", "--format=%(objectmode)", "-z"],
      outputMode: "truncate",
    }).pipe(
      Effect.match({
        onFailure: () => true,
        onSuccess: (result) => result.stdoutTruncated || result.stdout.includes("160000\0"),
      }),
    );

  // $displaypath is relative to cwd, so "../" marks submodules outside a nested workspace.
  const listSubmodules = Effect.fn("GitVcsDriver.listSubmodules")(function* (cwd: string) {
    const result = yield* execute({
      operation: "GitVcsDriver.checkpoints.listSubmodules",
      cwd,
      args: ["submodule", "foreach", "--quiet", 'printf "%s\\0" "$displaypath"'],
    });
    return result.stdout
      .split("\0")
      .filter((entry) => entry !== "" && !entry.startsWith("../"))
      .map((entry) => path.join(cwd, entry));
  });

  // git submodule foreach fails for good on a gitlink .gitmodules does not name, as a clone added
  // with plain git add leaves. This lists every checkout the index links to instead.
  const listNestedCheckouts = (cwd: string) =>
    listSubmodules(cwd).pipe(
      Effect.catchIf(Schema.is(VcsProcessExitError), () =>
        execute({
          operation: "GitVcsDriver.checkpoints.listNestedCheckouts",
          cwd,
          args: ["ls-files", "--stage", "-z"],
          env: { GIT_OPTIONAL_LOCKS: "0" },
          maxOutputBytes: Number.POSITIVE_INFINITY,
        }).pipe(
          Effect.flatMap((listed) =>
            Effect.filter(
              listed.stdout
                .split("\0")
                .filter((entry) => entry.startsWith("160000 "))
                .map((entry) => path.join(cwd, entry.slice(entry.indexOf("\t") + 1))),
              (checkout) => fileSystem.exists(path.join(checkout, ".git")),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new VcsProcessExitError({
                    operation: "GitVcsDriver.checkpoints.listNestedCheckouts",
                    command: "git",
                    cwd,
                    exitCode: 0,
                    detail: `Could not list nested checkouts: ${cause.message}`,
                  }),
              ),
            ),
          ),
        ),
      ),
    );

  // Git defaults and macOS writeout-only can leave empty refs after crashes; flush before publication.
  // Set fsync first: Git 2.36 ignores unknown batch without resetting the method.
  // Batch fully flushes refs and equals fsync on macOS HFS+/APFS and Windows NTFS/ReFS.
  // Keep per-object fsync elsewhere; VcsProcess retries unsupported macOS full flushes with plain fsync.
  const durableWrite = [
    "-c",
    "core.fsync=objects,reference",
    "-c",
    "core.fsyncMethod=fsync",
    ...(hostPlatform === "darwin" || hostPlatform === "win32"
      ? ["-c", "core.fsyncMethod=batch"]
      : []),
  ] as const;

  const updateRef = [...VcsProcess.NO_HOOKS_CONFIG_ARGS, "update-ref"] as const;

  // Checkpoints must handle existing paths beyond Windows MAX_PATH, even when
  // core.longpaths is disabled in the user's Git configuration.
  const longPaths = hostPlatform === "win32" ? ["-c", "core.longpaths=true"] : [];
  const restoreConfig = [...VcsProcess.NO_HOOKS_CONFIG_ARGS, ...longPaths];
  // `> NUL` in a POSIX shell creates a real file on Windows that Git can neither open nor remove,
  // and so do other device names such as `aux.c`. One fails all of `git add` and `git clean`. Git
  // matches a pathspec against every path, so only folders where staging has failed on such a file
  // pay for one, and only for the names it failed on.
  const deviceNamesByFolder = new Map<string, ReadonlySet<string>>();
  // Keep the wildcard: add fails on an ignored path that a literal pathspec names, even to exclude it.
  const excludeDeviceFiles = (cwd: string) =>
    [...(deviceNamesByFolder.get(cwd) ?? [])].flatMap((device) =>
      deviceFilePatterns(device).flatMap((name) => [
        `:(exclude,icase,glob)**/${name}`,
        `:(exclude,icase,glob)**/${name}/**`,
      ]),
    );
  // As an ignore rule, clean also passes over the file inside a folder it would otherwise remove.
  const keepDeviceFiles =
    hostPlatform === "win32"
      ? WINDOWS_DEVICE_PATTERNS.flatMap(deviceFilePatterns).flatMap((name) => [
          "-e",
          name.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`),
        ])
      : [];

  // Newest first: the commit each HEAD move landed on, when, and Git's reason for it.
  const readHeadMoves = (cwd: string) =>
    execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
      cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--walk-reflogs",
        "-n",
        String(HEAD_MOVES_SCAN_LIMIT),
        "--date=unix",
        "--format=%H %gd %gs",
        "HEAD",
        "--",
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) =>
        result.exitCode !== 0
          ? []
          : result.stdout.split("\n").flatMap((line) => {
              const [, to, at, reason] = /^([0-9a-f]+) HEAD@\{(\d+)\} (.*)$/.exec(line) ?? [];
              return to === undefined || at === undefined || reason === undefined
                ? []
                : [{ to, at, reason }];
            }),
      ),
      Effect.orElseSucceed(() => []),
    );

  // A checkpoint taken after a branch switch has a second parent: the checkpoint before it with
  // the switch applied, which is where that turn started. Other ranges start at `from` itself.
  const resolveTurnStart = (input: VcsDriver.VcsListAuthoredPathsInput) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveTurnStart",
      cwd: input.cwd,
      args: [
        "-c",
        "log.showSignature=false",
        "log",
        "--no-walk=unsorted",
        "--format=%H %P",
        `${input.fromCheckpointRef}^{commit}`,
        `${input.toCheckpointRef}^2`,
      ],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result): string => {
        const [fromLine = "", startLine = ""] = result.stdout.trimEnd().split("\n");
        const [start = "", , startedFrom] = startLine.split(" ");
        return result.exitCode === 0 && startedFrom === fromLine.split(" ")[0]
          ? start
          : input.fromCheckpointRef;
      }),
    );

  const readRestoreConfig = (cwd: string, operation: string) =>
    execute({
      operation,
      cwd,
      args: [
        "config",
        "--null",
        "--get-regexp",
        "^core\\.(sparsecheckout|ignorecase|excludesfile)$",
      ],
      allowNonZeroExit: true,
    });

  const configBool = (config: VcsProcess.VcsProcessOutput, key: string) => {
    const value = CheckpointCaptureIndex.lastConfigValue(config.stdout, key);
    return value !== undefined && CheckpointCaptureIndex.gitBool(value);
  };

  const externalIgnoreFingerprint = Effect.fnUntraced(function* (
    cwd: string,
    repository: Pick<
      Effect.Success<ReturnType<typeof resolveCaptureRepository>>,
      "topLevel" | "prefix" | "gitCommonDir"
    >,
    options?: {
      readonly config?: VcsProcess.VcsProcessOutput;
      readonly restoreCommit?: string;
    },
  ) {
    return yield* Effect.gen(function* () {
      const env = yield* HostProcess.Environment;
      if (VcsProcess.hasGitConfigFileOverride(env, hostPlatform)) return null;
      const root =
        repository.topLevel ??
        (repository.prefix === ""
          ? yield* fileSystem.realPath(cwd)
          : (yield* execute({
              operation: "GitVcsDriver.checkpoints.externalIgnoreFingerprint",
              cwd,
              args: ["rev-parse", "--show-toplevel"],
            })).stdout.replace(/\r?\n$/, ""));
      const operation = "GitVcsDriver.checkpoints.externalIgnoreFingerprint";
      const config = options?.config ?? (yield* readRestoreConfig(root, operation));
      if (
        (config.exitCode !== 0 && config.exitCode !== 1) ||
        config.stdoutTruncated ||
        config.stdoutInvalidUtf8
      )
        return null;
      const ignoreCase = configBool(config, "core.ignorecase");
      const configured = CheckpointCaptureIndex.lastConfigValue(config.stdout, "core.excludesfile");
      if (configured === null) return null;
      const home = env.HOME || (yield* HostProcess.HomeDirectory);
      let global =
        configured ?? path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "git", "ignore");
      if (configured !== undefined) {
        if (env.HOME && (configured === "~" || configured.startsWith("~/"))) {
          global = configured === "~" ? env.HOME : path.join(env.HOME, configured.slice(2));
        } else if (configured.startsWith("~") || configured.startsWith("%(prefix)/")) {
          // Only Git knows its installation prefix and other users' home directories.
          const expanded = yield* execute({
            operation,
            cwd: root,
            args: ["config", "--null", "--type=path", "--get", "core.excludesFile"],
            allowNonZeroExit: true,
          });
          if (expanded.exitCode !== 0 || expanded.stdoutTruncated || expanded.stdoutInvalidUtf8)
            return null;
          global = expanded.stdout.replace(/\0$/, "");
        }
      }
      // Ignored directories cannot re-include their contents. Rules in the restore tree are
      // restored before clean, so only fingerprint ignored files that the tree cannot supply.
      const ignored = yield* execute({
        operation,
        cwd,
        args: [
          ...longPaths,
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.quotePath=true",
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--full-name",
          ...(options?.restoreCommit === undefined ? [] : [`--with-tree=${options.restoreCommit}`]),
          "--",
          ":(glob,icase)**/.gitignore",
        ],
        env: { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "0" },
        maxOutputBytes: EXTERNAL_IGNORE_MAX_BYTES,
        outputMode: "error",
      });
      if (
        ignored.stderr ||
        ignored.stderrTruncated ||
        ignored.stdoutTruncated ||
        ignored.stdoutInvalidUtf8
      )
        return null;
      // Drop directory entries before decoding paths that might not be UTF-8.
      const inside = ignored.stdout
        .split("\n")
        .filter((quoted) => quoted !== "" && !/\/"?$/.test(quoted))
        .map(unquoteGitPatchPath)
        .sort();
      if (inside.some((name) => name.includes("\uFFFD"))) return null;
      const sources = [
        ...repository.prefix
          .split("/")
          .filter(Boolean)
          .map((_, depth, parts) => path.join(root, ...parts.slice(0, depth), ".gitignore")),
        path.join(repository.gitCommonDir, "info", "exclude"),
        global === "" ? null : path.resolve(root, global),
        ...inside.map((name) => path.join(root, name)),
      ];
      return yield* Effect.tryPromise({
        catch: () => "unreadable" as const,
        try: async () => {
          const hash = NodeCrypto.createHash("sha256");
          // Earlier fingerprints covered only external rules, even when no files are listed now.
          hash.update("v2\0").update(inside.join("\0")).update("\0");
          hash.update(ignoreCase ? "ignorecase:true\0" : "ignorecase:false\0");
          let remaining = EXTERNAL_IGNORE_MAX_BYTES;
          for (const source of sources) {
            const stat =
              source === null
                ? undefined
                : await NodeFSP.lstat(source, { bigint: true }).catch(
                    (cause: NodeJS.ErrnoException) => {
                      if (cause.code === "ENOENT") return undefined;
                      throw cause;
                    },
                  );
            if (source === null || stat === undefined) {
              hash.update("missing\0");
              continue;
            }
            if (stat.isSymbolicLink()) return null;
            const directory = path.dirname(source);
            const physical = await NodeFSP.realpath(directory);
            if (path.relative(directory, physical) !== "") return null;
            if (!stat.isFile()) {
              hash.update("non-file\0");
              continue;
            }
            if (stat.size > BigInt(remaining)) return null;
            const handle = await NodeFSP.open(
              source,
              NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
            );
            try {
              const opened = await handle.stat({ bigint: true });
              if (
                !opened.isFile() ||
                opened.ino !== stat.ino ||
                opened.dev !== stat.dev ||
                opened.ctimeNs !== stat.ctimeNs ||
                opened.size !== stat.size
              )
                return null;
              const bytes = Buffer.alloc(Number(opened.size) + 1);
              let offset = 0;
              while (offset < bytes.length) {
                const { bytesRead } = await handle.read(
                  bytes,
                  offset,
                  bytes.length - offset,
                  offset,
                );
                if (bytesRead === 0) break;
                offset += bytesRead;
              }
              const after = await handle.stat({ bigint: true });
              const current = await NodeFSP.lstat(source, { bigint: true });
              if (
                offset !== Number(stat.size) ||
                after.ctimeNs !== stat.ctimeNs ||
                after.mtimeNs !== stat.mtimeNs ||
                after.size !== stat.size ||
                current.ino !== stat.ino ||
                current.dev !== stat.dev ||
                !current.isFile()
              )
                return null;
              remaining -= offset;
              hash.update(`file:${offset}\0`).update(bytes.subarray(0, offset));
            } finally {
              await handle.close();
            }
          }
          return hash.digest("hex");
        },
      });
    }).pipe(Effect.orElseSucceed(() => null));
  });

  const readCheckpointBody = (cwd: string, commit: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.readCheckpointBody",
      cwd,
      args: ["-c", "log.showSignature=false", "log", "--no-walk", "--format=%B", commit],
    }).pipe(Effect.map(({ stdout }) => stdout));

  const unstageBeforeRestore = (staged: ReadonlyArray<string>, ignoreCase: boolean) => {
    const additions: Array<{ readonly oid: string; readonly quoted: string }> = [];
    const missing = new Set<string>();
    for (const line of staged) {
      const [, mode, oid, status, quoted] =
        /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([AD])\t(.*)$/.exec(line) ?? [];
      if (oid === undefined || quoted === undefined) continue;
      if (status === "D") missing.add(foldAsciiCase(quoted));
      else if (mode !== "160000") additions.push({ oid, quoted });
    }
    // A case-only rename stays staged so restore can put its spelling back.
    return ignoreCase
      ? additions.filter(({ quoted }) => !missing.has(foldAsciiCase(quoted)))
      : additions;
  };

  const prepareRestore = Effect.fn("GitVcsDriver.checkpoints.prepareRestore")(function* (
    input: Pick<VcsDriver.VcsRestoreCheckpointInput, "cwd" | "excludePaths">,
    commit: string,
    keepFromPreflight = false,
    restoreConfig?: VcsProcess.VcsProcessOutput,
  ) {
    const operation = "GitVcsDriver.checkpoints.prepareRestore";
    const config = restoreConfig ?? (yield* readRestoreConfig(input.cwd, operation));
    const ignoreCase = configBool(config, "core.ignorecase");
    const saved = EXTERNAL_IGNORE_PATTERN.exec(yield* readCheckpointBody(input.cwd, commit))?.[1];
    const keepUntracked =
      keepFromPreflight ||
      saved === undefined ||
      saved === "unknown" ||
      saved !==
        (yield* externalIgnoreFingerprint(
          input.cwd,
          yield* resolveCaptureRepository(input.cwd, operation),
          { config, restoreCommit: commit },
        ));
    const read = (args: ReadonlyArray<string>) =>
      execute({
        operation,
        cwd: input.cwd,
        args: [
          "-c",
          "core.quotePath=true",
          ...args,
          "--",
          ".",
          ...excludedPathspecs(input.excludePaths),
        ],
        maxOutputBytes: Number.POSITIVE_INFINITY,
      }).pipe(Effect.map(({ stdout }) => stdout.split("\n").filter(Boolean)));
    const [untracked, staged] = yield* Effect.all(
      [
        read([
          "ls-files",
          "--others",
          ...(keepUntracked ? [] : ["--exclude-standard"]),
          "--full-name",
        ]),
        read([
          "-c",
          "diff.relative=false",
          "diff",
          "--cached",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          "--ignore-submodules=none",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ita-visible-in-index",
          `--diff-filter=${ignoreCase ? "AD" : "A"}`,
          commit,
        ]),
      ],
      { concurrency: 2 },
    );
    const unstaged = unstageBeforeRestore(staged, ignoreCase);
    if (keepUntracked && (untracked.length > 0 || unstaged.length > 0)) {
      const paths = (yield* execute({
        operation,
        cwd: input.cwd,
        args: ["-c", "core.quotePath=true", "ls-tree", "-r", "--full-tree", "--name-only", commit],
        maxOutputBytes: Number.POSITIVE_INFINITY,
      })).stdout
        .split("\n")
        .filter(Boolean);
      const key = (quoted: string) => foldAsciiCase(gitPathBytes(quoted).replace(/\/$/, ""));
      const checkpointPaths = new Set(paths);
      const candidates = [...untracked, ...unstaged.map(({ quoted }) => quoted)].filter(
        (quoted) => !checkpointPaths.has(quoted),
      );
      const tracked = new Set(paths.map(key));
      const parents = (name: string) => {
        const result: string[] = [];
        for (
          let offset = name.lastIndexOf("/");
          offset > 0;
          offset = name.lastIndexOf("/", offset - 1)
        )
          result.push(name.slice(0, offset));
        return result;
      };
      const directories = new Set([...tracked].flatMap(parents));
      const conflict = candidates.find((quoted) => {
        const name = key(quoted);
        return (
          tracked.has(name) ||
          directories.has(name) ||
          parents(name).some((parent) => tracked.has(parent))
        );
      });
      if (conflict !== undefined) {
        return yield* new VcsUnsupportedOperationError({
          operation: VcsDriver.RESTORE_REFUSED_OPERATION,
          kind: "git",
          detail: `Files could not be reverted because the restore would replace the untracked path ${conflict}. Move it first, then try again.`,
        });
      }
    }
    return { keepUntracked, unstaged };
  });

  const isRestoreSubmodule = (
    input: Pick<VcsDriver.VcsRestoreCheckpointInput, "cwd" | "excludePaths">,
    cwd: string,
  ) =>
    cwd !== input.cwd &&
    isWithinRoot(path, cwd, input.cwd) &&
    !(input.excludePaths ?? []).some((relative) => {
      const excluded = path.resolve(input.cwd, relative);
      return cwd === excluded || isWithinRoot(path, cwd, excluded);
    });

  const refuseRestoreIndex = (cwd: string, detail: string) =>
    new VcsProcessExitError({
      operation: "GitVcsDriver.checkpoints.checkRestoreIndex",
      command: "git restore",
      cwd,
      exitCode: 128,
      detail,
    });

  const restoreIndexLockPath = Effect.fn("GitVcsDriver.checkpoints.restoreIndexLockPath")(
    function* (cwd: string) {
      const physicalCwd = yield* fileSystem
        .realPath(cwd)
        .pipe(
          Effect.mapError((cause) =>
            refuseRestoreIndex(cwd, `Could not resolve the worktree: ${cause.message}`),
          ),
        );
      const directIndex =
        (yield* NamedRepository) === null ? yield* resolveDirectIndexPath(physicalCwd) : null;
      const index =
        directIndex ??
        path.resolve(
          physicalCwd,
          (yield* execute({
            operation: "GitVcsDriver.checkpoints.checkRestoreIndex",
            cwd: physicalCwd,
            args: ["rev-parse", "--git-path", "index"],
          })).stdout.replace(/\r?\n$/, ""),
        );
      return `${index}.lock`;
    },
  );

  const checkRestoreIndex = Effect.fn("GitVcsDriver.checkpoints.checkRestoreIndex")(function* (
    cwd: string,
    lockPath?: string,
  ) {
    const lock = lockPath ?? (yield* restoreIndexLockPath(cwd));
    const exists = yield* fileSystem.lstat(lock).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(false)
          : Effect.fail(
              refuseRestoreIndex(cwd, `Could not check the Git index lock: ${cause.message}`),
            ),
      ),
    );
    if (exists) return yield* refuseRestoreIndex(cwd, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
  });

  const prepareRestoreTree = Effect.fn("GitVcsDriver.checkpoints.prepareRestoreTree")(function* (
    input: Pick<VcsDriver.VcsRestoreCheckpointInput, "cwd" | "excludePaths" | "checkpointRef">,
    commit: string,
  ): Effect.fn.Return<VcsDriver.VcsRestorePreflight, VcsError> {
    const { keepUntracked } = yield* prepareRestore(input, commit);
    const preflight = { commit, keepUntracked };
    if (!(yield* hasGitlinks(input.cwd))) return preflight;
    const submodules = new Map<string, VcsDriver.VcsRestorePreflight>();
    for (const cwd of yield* listNestedCheckouts(input.cwd)) {
      if (!isRestoreSubmodule(input, cwd)) continue;
      const oid = yield* resolveCheckpointCommit(cwd, input.checkpointRef);
      if (oid === null) continue;
      yield* checkRestoreIndex(cwd);
      submodules.set(
        cwd,
        yield* prepareRestoreTree({ cwd, checkpointRef: input.checkpointRef }, oid),
      );
    }
    return { ...preflight, submodules };
  });

  // Nested checkouts have their own checkpoints; unexcluded, the outer one records them as gitlinks.
  const excludedPathspecs = (excludePaths: ReadonlyArray<string> | undefined) =>
    (excludePaths ?? []).map((relativePath) => `:(exclude,literal)${relativePath}`);

  const checkpointIdentity: NodeJS.ProcessEnv = {
    GIT_AUTHOR_NAME: "T3 Code",
    GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
    GIT_COMMITTER_NAME: "T3 Code",
    GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
  };

  const captureIndexes = CheckpointCaptureIndex.make(execute, fileSystem, path);

  // Index files known to hold no assume-unchanged or skip-worktree entry, by the checksum Git
  // writes at the end of the index over its whole content, flags included. A stat can match a
  // rewritten index (recycled inode, coarse mtime); the checksum cannot.
  const unflaggedIndexes = new Map<string, string>();

  // A linked worktree keeps `.git` as a file naming its git directory; its index is there, not
  // beside the gitfile. Reading the gitfile costs no Git process, so worktrees cache like checkouts.
  const resolveDirectIndexPath = Effect.fnUntraced(function* (cwd: string) {
    const gitEntry = path.join(cwd, ".git");
    const gitEntryInfo = yield* fileSystem.stat(gitEntry).pipe(Effect.option);
    if (Option.isNone(gitEntryInfo)) return null;
    if (gitEntryInfo.value.type === "Directory") {
      return path.join(gitEntry, "index");
    }
    const target = yield* fileSystem.readFileString(gitEntry).pipe(
      Effect.map(parseGitfileTarget),
      Effect.orElseSucceed(() => undefined),
    );
    return target === undefined ? null : path.join(path.resolve(cwd, target), "index");
  });

  // Null when the index is too large or in a format only Git reads.
  const readIndexFlags = Effect.fnUntraced(
    function* (indexPath: string) {
      const { size } = yield* fileSystem.stat(indexPath);
      if (size > IN_PROCESS_INDEX_MAX_BYTES) return null;
      return indexHasFlaggedEntries(yield* fileSystem.readFile(indexPath));
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
  );

  // Status hides edits to assume-unchanged and skip-worktree entries; a capture reads them.
  const hasFlaggedIndexEntries = Effect.fn("GitVcsDriver.hasFlaggedIndexEntries")(function* (
    cwd: string,
  ) {
    const indexPath = yield* resolveDirectIndexPath(cwd);
    const indexKey = indexPath === null ? null : yield* captureIndexes.checksum(indexPath);
    if (indexKey !== null && unflaggedIndexes.get(cwd) === indexKey) return false;
    const directFlagged = indexPath === null ? null : yield* readIndexFlags(indexPath);
    const flagged = directFlagged ?? (yield* scanIndexFlags(cwd));
    if (flagged) unflaggedIndexes.delete(cwd);
    else if (indexKey !== null) unflaggedIndexes.set(cwd, indexKey);
    return flagged;
  });

  const prepareOperation = "GitVcsDriver.checkpoints.prepareCheckpoint";
  const scanIndexFlags = Effect.fn("GitVcsDriver.scanIndexFlags")(function* (
    cwd: string,
    scratch?: { args: readonly string[]; env: NodeJS.ProcessEnv },
  ) {
    let flagged = false;
    let recordStart = true;
    yield* vcsProcess.run({
      operation: scratch ? prepareOperation : "GitVcsDriver.checkpoints.resolveCleanHead",
      command: "git",
      cwd,
      args: [...(scratch?.args ?? []), "ls-files", "-v", "-z"],
      ...(scratch ? { env: scratch.env } : {}),
      maxOutputBytes: 1,
      outputMode: "truncate",
      // Only each record's leading tag matters; scan NUL-delimited records.
      onStdoutChunk: (chunk) => {
        let start = 0;
        while (start < chunk.length && !flagged) {
          if (recordStart) {
            const tag = chunk[start]!;
            flagged = (tag >= 97 && tag <= 122) || tag === 83;
          }
          const end = chunk.indexOf(0, start);
          recordStart = end !== -1;
          if (!recordStart) break;
          start = end + 1;
        }
      },
    });
    return flagged;
  });

  // Scratch split-index writes can expire sharedindex files still used by the real index.
  const indexConfig = [
    ...VcsProcess.NO_HOOKS_CONFIG_ARGS,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "sparse.expectFilesOutsideOfPatterns=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "splitIndex.sharedIndexExpire=never",
    // ignorestat marks entries update-index or add writes assume-unchanged, so a kept index
    // would hide later edits of them from add -A.
    "-c",
    "core.ignorestat=false",
  ];

  // One read for sparse checkout and the config deciding the blobs of unchanged files.
  const readCaptureConfig = (cwd: string, operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION) =>
    execute({
      operation,
      cwd,
      args: [
        "config",
        "--null",
        "--get-regexp",
        "^(core\\.(sparsecheckout|autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode|checkstat|trustctime|ignorestat|attributesfile|excludesfile|checkroundtripencoding)|filter\\..*)$",
      ],
      allowNonZeroExit: true,
    });

  // The working-tree root is never ignored. Probe a subdirectory without the trailing slash
  // Git adds to ".", which a blank or whitespace-only ignore line matches as an empty pattern.
  const isWorkspaceIgnored = Effect.fnUntraced(function* (cwd: string, prefix: string) {
    return (
      prefix !== "" &&
      (yield* filterIgnoredPaths(cwd, [`../${prefix.slice(0, -1).split("/").at(-1)}`])).length === 0
    );
  });

  // One bounded, disposable index per server. Only its HEAD entries and stat cache are reusable.
  // A composer can disappear or submit immediately, so captures never wait for this work.
  let prepared:
    | {
        cwd: string;
        indexPath: string;
        gitCommonDir: string;
        stamp: string;
        head: string;
        config: string;
        checksum: string;
        indexTime: number;
        bytes: Uint8Array;
      }
    | undefined;
  // Changes when HEAD moves or the repository's config is written. Only decides whether to prepare
  // again, so what it misses is harmless: a capture compares HEAD and the config itself.
  const preparationStamp = (indexPath: string, gitCommonDir: string) => {
    const gitDirectory = path.dirname(indexPath);
    return Effect.forEach(
      [
        path.join(gitDirectory, "HEAD"),
        path.join(gitDirectory, "logs", "HEAD"),
        path.join(gitCommonDir, "config"),
      ],
      (file) =>
        fileSystem.stat(file).pipe(
          Effect.map(
            ({ size, mtime }) =>
              `${size}:${Option.match(mtime, { onNone: () => "", onSome: (at) => at.getTime() })}`,
          ),
          Effect.orElseSucceed(() => ""),
        ),
    ).pipe(Effect.map((stats) => stats.join("|")));
  };
  const prepareCheckpoint = Effect.fn(prepareOperation)(
    function* (cwd: string) {
      const ready = prepared;
      if (
        ready?.cwd === cwd &&
        ready.stamp === (yield* preparationStamp(ready.indexPath, ready.gitCommonDir)) &&
        ready.checksum === (yield* captureIndexes.checksum(ready.indexPath))
      )
        return;
      const { head, indexPath, gitCommonDir, prefix } = yield* resolveCaptureRepository(
        cwd,
        prepareOperation,
      );
      if (!head || !indexPath || prefix !== "") return;
      const stamp = yield* preparationStamp(indexPath, gitCommonDir);
      const source = yield* fileSystem.open(indexPath, { flag: "r" });
      const { size, mtime } = yield* source.stat;
      if (size < 44n || size > IN_PROCESS_INDEX_MAX_BYTES || Option.isNone(mtime)) return;
      const indexTime = Math.floor((mtime.value.getTime() - 1) / 1000);
      if (indexTime <= 0) return;
      const config = yield* readCaptureConfig(cwd, prepareOperation);
      if (
        config.exitCode > 1 ||
        CheckpointCaptureIndex.lastConfigValue(config.stdout, "core.sparsecheckout") !== undefined
      )
        return;

      // Even a Git index rewrite can run a hook or inspect racy files. Keep it away from
      // the working tree and never fetch missing objects on behalf of an unsent prompt.
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        // TMPDIR can be inside the project and get staged by a concurrent capture.
        directory: gitCommonDir,
        prefix: CHECKPOINT_PREPARATION_PREFIX,
      });
      const workTree = path.join(directory, "worktree");
      yield* fileSystem.makeDirectory(workTree);
      const scratch = path.join(directory, "index");
      const contents = yield* source.readAlloc(Number(size));
      if (Option.isNone(contents) || contents.value.length !== Number(size)) return;
      yield* fileSystem.writeFile(scratch, contents.value);
      const checksum = yield* captureIndexes.checksum(scratch);
      if (checksum === null) return;
      // Git 2.54 can run configured hooks independently of hooksPath. Only git config
      // honors GIT_CONFIG, so clear it to see the same settings as read-tree.
      const hooks = yield* execute({
        operation: prepareOperation,
        cwd,
        args: ["config", "--name-only", "--get-regexp", "^hook\\."],
        env: { GIT_CONFIG: undefined },
        allowNonZeroExit: true,
      });
      if (hooks.exitCode !== 1 || hooks.stdout !== "") return;
      const args = indexConfig;
      const env = {
        GIT_INDEX_FILE: scratch,
        GIT_WORK_TREE: workTree,
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      };
      yield* execute({
        operation: prepareOperation,
        cwd,
        args: [...args, "read-tree", "--reset", head],
        env,
      });
      if ((yield* fileSystem.stat(scratch)).size > IN_PROCESS_INDEX_MAX_BYTES) return;
      const bytes = yield* fileSystem.readFile(scratch);
      const directFlagged = indexHasFlaggedEntries(bytes);
      if (directFlagged === true) return;
      if (directFlagged === null && (yield* scanIndexFlags(cwd, { args, env }))) return;
      prepared = {
        cwd,
        indexPath,
        gitCommonDir,
        stamp,
        head,
        config: config.stdout,
        checksum,
        indexTime,
        bytes,
      };
    },
    (effect) => effect.pipe(Effect.scoped, Effect.ignore),
  );

  const activeScratch = new Set<string>();
  const abandonedScratch = new Set<string>();
  const lastScratchSweepAt = new Map<string, number>();
  const removeScratch = (target: string, recursive: boolean, warn?: boolean, defer = true) =>
    Effect.suspend(() => fileSystem.remove(target, { recursive, force: true })).pipe(
      Effect.retry({
        times: 5,
        while: isTransientRemovalError,
        schedule: Schedule.exponential("50 millis"),
      }),
      Effect.tap(() => Effect.sync(() => abandonedScratch.delete(target))),
      Effect.catch((cause) => {
        if (isTransientRemovalError(cause)) {
          if (defer && abandonedScratch.size < 64) abandonedScratch.add(target);
        } else {
          abandonedScratch.delete(target);
        }
        return warn
          ? Effect.logWarning("Could not remove private checkpoint objects", {
              reason: cause.reason._tag,
            })
          : Effect.void;
      }),
    );
  const claimScratchSweep = (key: string, now: number) => {
    const lastSweep = lastScratchSweepAt.get(key);
    if (lastSweep !== undefined && now - lastSweep < STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS) {
      return false;
    }
    if (lastScratchSweepAt.size >= 128) lastScratchSweepAt.clear();
    lastScratchSweepAt.set(key, now);
    return true;
  };
  const isOldScratch = (now: number, entry: string, fileOnly = false) =>
    fileSystem.stat(entry).pipe(
      Effect.map(
        (s) =>
          (!fileOnly || s.type === "File") &&
          Option.isSome(s.mtime) &&
          now - s.mtime.value.getTime() > STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS,
      ),
      Effect.orElseSucceed(() => false),
    );
  // A server that crashed during an index refresh leaves its copy and Git's lock beside the index.
  // Untraced: runs inside captureCheckpoint's span.
  const reclaimIndexRefreshCopies = Effect.fnUntraced(function* (indexDirectory: string) {
    const now = yield* Clock.currentTimeMillis;
    if (!claimScratchSweep(path.join(indexDirectory, "index"), now)) return;
    const entries = yield* fileSystem
      .readDirectory(indexDirectory)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    for (const name of entries) {
      const createdAt = indexRefreshCreatedAt(name);
      if (createdAt === null || now - createdAt <= STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS) continue;
      const target = path.join(indexDirectory, name);
      if (!(yield* isOldScratch(now, target, true))) continue;
      yield* fileSystem.remove(target, { force: true }).pipe(Effect.ignore);
    }
  });
  // Untraced: runs inside captureCheckpoint's span before acquiring new scratch paths.
  const reclaimCheckpointScratch = Effect.fnUntraced(function* (
    gitCommonDir: string,
    sharedObjects: string,
  ) {
    for (const target of abandonedScratch) {
      if (activeScratch.has(target)) continue;
      const done = yield* fileSystem.remove(target, { recursive: true, force: true }).pipe(
        Effect.as(true),
        Effect.catch((cause) => Effect.succeed(!isTransientRemovalError(cause))),
      );
      if (done) abandonedScratch.delete(target);
    }
    const now = yield* Clock.currentTimeMillis;
    if (!claimScratchSweep(gitCommonDir, now)) return;
    for (const [dir, prefix, recursive] of [
      [sharedObjects, "tmp_objdir-t3-checkpoint-", true],
      [gitCommonDir, CHECKPOINT_INDEX_PREFIX, false],
      // A preparation takes seconds, so an hour without a write means its server was killed.
      [gitCommonDir, CHECKPOINT_PREPARATION_PREFIX, true],
    ] as const) {
      const entries = yield* fileSystem
        .readDirectory(dir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of entries) {
        const target = path.join(dir, name);
        if (!name.startsWith(prefix) || activeScratch.has(target)) continue;
        if (!recursive) {
          const createdAt = parseCheckpointIndexCreatedAt(name);
          if (createdAt === null || now - createdAt <= STALE_CHECKPOINT_SCRATCH_MAX_AGE_MS)
            continue;
        }
        if (!(yield* isOldScratch(now, target, !recursive))) continue;
        if (recursive) {
          const kids = yield* fileSystem
            .readDirectory(target, { recursive: true })
            .pipe(Effect.orElseSucceed(() => null));
          if (
            kids === null ||
            (prefix === CHECKPOINT_PREPARATION_PREFIX &&
              !kids.every((kid) => CHECKPOINT_PREPARATION_ENTRIES.has(kid))) ||
            (yield* Effect.forEach(kids, (c) => isOldScratch(now, path.join(target, c)), {
              concurrency: 16,
            })).includes(false)
          )
            continue;
        }
        yield* fileSystem.remove(target, { recursive, force: true }).pipe(Effect.ignore);
      }
    }
  });

  /**
   * What is on disk where `target` has a file and the scratch index in `env` has none, as when a
   * path was ignored after the checkpoint. A restore overwrites these without asking. Returned as
   * Git quotes them, which keeps the bytes of names that are not UTF-8.
   */
  const listReplacedPaths = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly prefix: string;
    readonly target: NonNullable<VcsDriver.VcsCaptureCheckpointInput["beforeRestoring"]>;
    readonly scope: ReadonlyArray<string>;
    readonly ignoreCase: boolean;
    readonly env: NodeJS.ProcessEnv;
  }) {
    const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
    const fold = (name: string) => (input.ignoreCase ? foldAsciiCase(name) : name);
    const commit = yield* resolveCheckpointCommit(input.cwd, input.target);
    if (commit === null) return [];
    const changes = yield* execute({
      operation,
      cwd: input.cwd,
      args: [
        "-c",
        "core.quotePath=true",
        // Not --no-relative, which Git before 2.28 rejects.
        "-c",
        "diff.relative=false",
        "diff",
        "--cached",
        "--raw",
        "--no-renames",
        "--ignore-submodules=none",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--diff-filter=AD",
        commit,
        "--",
        ...input.scope,
      ],
      env: input.env,
      maxOutputBytes: Number.POSITIVE_INFINITY,
    });
    const missing: Array<{ readonly quoted: string; readonly gitlink: boolean }> = [];
    const addedFolded = new Set<string>();
    const nestedRepositories = new Set<string>();
    for (const line of changes.stdout.split("\n")) {
      const [, before, after, status, quoted] =
        /^:([0-7]{6}) ([0-7]{6}) [0-9a-f.]+ [0-9a-f.]+ ([AD])\t(.*)$/.exec(line) ?? [];
      if (quoted === undefined) continue;
      if (status === "D") missing.push({ quoted, gitlink: before === "160000" });
      else if (after === "160000") nestedRepositories.add(gitPathBytes(quoted));
      else if (input.ignoreCase) addedFolded.add(foldAsciiCase(quoted));
    }
    if (missing.length === 0) return [];
    const root = path.resolve(
      yield* fileSystem.realPath(input.cwd).pipe(Effect.orElseSucceed(() => input.cwd)),
      ...input.prefix.split("/").flatMap((part) => (part === "" ? [] : [".."])),
    );
    // Names are bytes here, one per character: two that are not UTF-8 can decode to the same text.
    const text = (name: string) => Buffer.from(name, "latin1").toString("utf8");
    const onDisk = (name: string) =>
      text(name).includes("\uFFFD")
        ? Buffer.concat([Buffer.from(root + path.sep), Buffer.from(name, "latin1")])
        : path.join(root, text(name));
    const readDisk = <A>(name: string, read: (target: string | Buffer) => Promise<A>) =>
      Effect.tryPromise({
        try: () =>
          read(onDisk(name)).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return null;
            throw cause;
          }),
        catch: (cause) =>
          new VcsProcessExitError({
            operation,
            command: "git add",
            cwd: input.cwd,
            exitCode: 0,
            detail: `Could not read the files a restore would replace: ${String(cause)}`,
          }),
      });
    type DiskType = "folder" | "file" | "other";
    const typeFrom = (entry: NodeFS.Stats | NodeFS.Dirent<Buffer>): DiskType =>
      entry.isDirectory() ? "folder" : entry.isFile() || entry.isSymbolicLink() ? "file" : "other";
    const types = new Map<string, DiskType | null>();
    const typeOf = Effect.fnUntraced(function* (name: string) {
      const known = types.get(name);
      if (known !== undefined) return known;
      const info = yield* readDisk(name, (target) => NodeFSP.lstat(target));
      const type = info === null ? null : typeFrom(info);
      types.set(name, type);
      return type;
    });
    const refuse = (name: string, why: string) =>
      new VcsUnsupportedOperationError({
        operation: VcsDriver.RESTORE_REFUSED_OPERATION,
        kind: "git",
        detail: `Files could not be reverted because the folder ${path.join(root, text(name))} is in the way and ${why}. Move it elsewhere, then try again.`,
      });
    // A folder's files count only when the snapshot does not have them already.
    const checkFolder = Effect.fnUntraced(function* (name: string) {
      const captured = new Set(
        (yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            ...indexConfig,
            "-c",
            "core.quotePath=true",
            "ls-files",
            "--cached",
            "--full-name",
            "--",
            // An argument cannot carry other bytes, so for those Git lists everything.
            text(name).includes("\uFFFD")
              ? ":(top)"
              : `:(top,literal${input.ignoreCase ? ",icase" : ""})${text(name)}`,
          ],
          env: input.env,
          maxOutputBytes: Number.POSITIVE_INFINITY,
        })).stdout
          .split("\n")
          .map((quoted) => fold(gitPathBytes(quoted))),
      );
      const folders = [name];
      let files = 0;
      for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
        const children = yield* readDisk(folder, (target) =>
          NodeFSP.readdir(target, { withFileTypes: true, encoding: "buffer" }),
        );
        for (const child of children ?? []) {
          const childName = `${folder}/${child.name.toString("latin1")}`;
          if (childName.endsWith("/.git")) return yield* refuse(name, "holds a Git repository");
          if (typeFrom(child) === "folder") folders.push(childName);
          else if (!captured.has(fold(childName)) && ++files > REPLACED_FOLDER_MAX_ENTRIES)
            return yield* refuse(name, "holds too many files to keep a copy of");
        }
      }
      return files > 0;
    });
    const replaced = new Set<string>();
    for (const { quoted, gitlink } of missing) {
      if (input.ignoreCase && addedFolded.has(foldAsciiCase(quoted))) continue;
      // Git quotes each byte that is not ASCII, and never the separators.
      const quotedParts = quoted.replace(/^"(.*)"$/, "$1").split("/");
      const quotedPrefix = (depth: number) => {
        const prefix = quotedParts.slice(0, depth).join("/");
        return quoted.startsWith('"') ? `"${prefix}"` : prefix;
      };
      let repository: string | undefined;
      for (let depth = 1; depth <= quotedParts.length; depth++) {
        const current = gitPathBytes(quotedPrefix(depth));
        if (nestedRepositories.has(current)) break;
        const type = yield* typeOf(current);
        if (type === null || type === "other") break;
        if (type === "folder" && depth < quotedParts.length) {
          if (repository === undefined && (yield* typeOf(`${current}/.git`)) !== null)
            repository = current;
          continue;
        }
        // Restoring a submodule leaves its folder alone.
        if (type === "folder" && gitlink) break;
        if (repository !== undefined)
          return yield* refuse(repository, "holds a Git repository of its own");
        if (type === "folder" && !(yield* checkFolder(current))) break;
        // A file or link where the checkpoint has a folder is replaced too.
        replaced.add(quotedPrefix(depth));
        break;
      }
    }
    return [...replaced];
  });

  type CaptureInput = VcsDriver.VcsCaptureCheckpointInput & {
    readonly rebuildIndex?: true;
    readonly prepareObjectsIn?: string;
  };
  // Annotated: the body captures submodules through `checkpoints`, which closes the inference loop.
  const capture: {
    readonly once: (
      input: CaptureInput,
    ) => Effect.Effect<
      VcsDriver.VcsCheckpointRange | null,
      VcsError | CheckpointCaptureIndex.StaleCaptureIndex
    >;
  } = {
    once: Effect.fn("GitVcsDriver.checkpoints.captureCheckpoint")(function* (input: CaptureInput) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      // git add rejects a pathspec naming an ignored folder, and skips that folder anyway.
      const exclusionPathspecs = excludedPathspecs(
        input.excludePaths === undefined || input.excludePaths.length === 0
          ? undefined
          : yield* filterIgnoredPaths(input.cwd, input.excludePaths),
      );
      const { gitCommonDir, indexPath, topLevel, prefix, headExists, head } =
        yield* resolveCaptureRepository(input.cwd);
      const preparing = input.prepareObjectsIn !== undefined;
      if (preparing && input.prepareObjectsIn !== gitCommonDir) return null;
      // Read the reflog alongside scratch index preparation, but finish before staging so a
      // branch switch during staging still belongs to the next checkpoint.
      const moves = yield* Effect.forkScoped(
        preparing || head === undefined ? Effect.succeed([]) : readHeadMoves(input.cwd),
        { startImmediately: true },
      );
      const { config, workspaceIgnored } = yield* Effect.all(
        {
          config: readCaptureConfig(input.cwd),
          workspaceIgnored: isWorkspaceIgnored(input.cwd, prefix),
        },
        { concurrency: "unbounded" },
      );
      const fingerprint = preparing
        ? null
        : yield* externalIgnoreFingerprint(
            input.cwd,
            { gitCommonDir, topLevel, prefix },
            { config },
          );
      const hostEnv = yield* HostProcess.Environment;
      // VcsProcess clears inherited object selectors, so every other command uses this store.
      const sharedObjects = path.join(gitCommonDir, "objects");
      const quotedObjects = quoteGitPatchPath(sharedObjects);
      yield* reclaimCheckpointScratch(gitCommonDir, sharedObjects);
      // A linked worktree's index is outside the common directory. Forked so staging does not wait;
      // uninterruptible so a started sweep finishes, as the next one is an hour away.
      yield* reclaimIndexRefreshCopies(
        indexPath === undefined ? gitCommonDir : path.dirname(indexPath),
      ).pipe(Effect.uninterruptible, Effect.forkScoped({ startImmediately: true }));
      const indexId = yield* random.uuidV4();
      const indexCreatedAt = yield* Clock.currentTimeMillis;
      const tempIndexPath = path.join(
        gitCommonDir,
        `${CHECKPOINT_INDEX_PREFIX}${indexCreatedAt}-${indexId}`,
      );
      // Isolate bulk-checkin packs so cleanup cannot remove another Git writer's objects.
      const privateObjects = yield* Effect.acquireRelease(
        fileSystem
          .makeTempDirectory({ directory: sharedObjects, prefix: "tmp_objdir-t3-checkpoint-" })
          .pipe(
            Effect.tap((directory) =>
              Effect.sync(() => {
                abandonedScratch.delete(directory);
                activeScratch.add(directory);
              }),
            ),
            Effect.mapError(
              (cause) =>
                new VcsCheckpointStorageError({
                  operation,
                  cwd: input.cwd,
                  stage: "isolate",
                  cause,
                }),
            ),
          ),
        (directory) =>
          removeScratch(directory, true, true).pipe(
            Effect.ensuring(Effect.sync(() => activeScratch.delete(directory))),
          ),
      );
      // git-lfs's clean filter copies each file into <lfs.storage>/tmp while hashing it and strands
      // that copy when killed. Give it storage that is removed with the capture's private objects.
      const privateLfs = path.join(privateObjects, "lfs");
      const publishLfsObjects = Effect.gen(function* () {
        const source = path.join(privateLfs, "objects");
        const objects = (yield* fileSystem.readDirectory(source, { recursive: true }).pipe(
          // Absent when no file went through the filter; any other failure must stop publication.
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
          Effect.mapError(
            (cause) =>
              new VcsCheckpointStorageError({
                operation,
                cwd: input.cwd,
                stage: "publish",
                cause,
              }),
          ),
        )).filter((entry) => /^[0-9a-f]{2}[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}$/.test(entry));
        if (objects.length === 0) return;
        const configured = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["config", "--null", "--get", "lfs.storage"],
          allowNonZeroExit: true,
        });
        // git-lfs reads config with -z and uses the value verbatim, spaces and tabs included.
        // It resolves a relative lfs.storage against the common Git directory.
        const configuredStorage = configured.stdout.split("\0", 1)[0] ?? "";
        const storage = path.resolve(gitCommonDir, configuredStorage || "lfs");
        yield* Effect.forEach(
          objects,
          (entry) =>
            Effect.gen(function* () {
              const from = path.join(source, entry);
              const to = path.join(storage, "objects", entry);
              if (yield* fileSystem.exists(to)) return;
              yield* fileSystem.makeDirectory(path.dirname(to), { recursive: true });
              // Identical oids are interchangeable, so losing a race to another writer is fine.
              // lfs.storage may be on another volume, where only a copy can move the object.
              const partial = `${to}.${indexId}`;
              yield* fileSystem.rename(from, to).pipe(
                Effect.catch((cause) =>
                  Effect.flatMap(fileSystem.exists(to), (exists) =>
                    exists
                      ? Effect.void
                      : fileSystem.copyFile(from, partial).pipe(
                          Effect.andThen(fileSystem.rename(partial, to)),
                          Effect.ensuring(
                            fileSystem.remove(partial, { force: true }).pipe(Effect.ignore),
                          ),
                          Effect.mapError(() => cause),
                        ),
                  ),
                ),
              );
            }),
          { concurrency: 16, discard: true },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new VcsCheckpointStorageError({ operation, cwd: input.cwd, stage: "publish", cause }),
          ),
        );
      });
      const commitEnv: NodeJS.ProcessEnv = {
        GIT_INDEX_FILE: tempIndexPath,
        GIT_OBJECT_DIRECTORY: privateObjects,
        // A filter must not publish refs that depend on our disposable store.
        GIT_QUARANTINE_PATH: privateObjects,
        // Git accepts C-quoted alternate paths, including path-list separators.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: quotedObjects.startsWith('"')
          ? quotedObjects
          : `"${quotedObjects}"`,
        GIT_AUTHOR_NAME: APP_NAME,
        GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
        GIT_COMMITTER_NAME: APP_NAME,
        GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
        // Any command on the scratch index can run the clean filter, not just add.
        ...VcsProcess.gitConfigEnv(hostEnv, "lfs.storage", privateLfs, hostPlatform),
      };

      const keptIndexPath = `${tempIndexPath}.keep`;
      const tempIndexFiles = [tempIndexPath, `${tempIndexPath}.lock`, keptIndexPath] as const;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          tempIndexFiles.forEach((f) => {
            abandonedScratch.delete(f);
            activeScratch.add(f);
          }),
        ),
        () => Effect.sync(() => tempIndexFiles.forEach((f) => activeScratch.delete(f))),
      );
      const cleanupTempIndex = (defer: boolean) =>
        Effect.forEach(tempIndexFiles, (f) => removeScratch(f, false, false, defer), {
          discard: true,
        });

      const range = yield* Effect.gen(function* () {
        const sparseValue = CheckpointCaptureIndex.lastConfigValue(
          config.stdout,
          "core.sparsecheckout",
        );
        let sparseCheckout =
          sparseValue !== undefined && CheckpointCaptureIndex.gitBool(sparseValue);
        if (sparseCheckout) {
          const help = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["add", "-h"],
            allowNonZeroExit: true,
          });
          sparseCheckout = /--(?:\[no-\])?sparse\b/.test(`${help.stdout}${help.stderr}`);
        }
        const captureIndex =
          head === undefined || topLevel === undefined || sparseCheckout || workspaceIgnored
            ? undefined
            : {
                location: captureIndexes.locate({
                  gitCommonDir,
                  checkpointRef: input.checkpointRef,
                  cwd: input.cwd,
                }),
                fingerprint: yield* captureIndexes.fingerprint({
                  cwd: input.cwd,
                  config: `${config.exitCode}\0${config.stdout}`,
                  gitCommonDir,
                  topLevel,
                  prefix,
                  hostEnv,
                }),
              };
        const claimed =
          captureIndex === undefined || input.rebuildIndex === true
            ? undefined
            : yield* captureIndexes.claim({
                ...captureIndex,
                topLevel: topLevel!,
                prefix,
                excludePaths: input.excludePaths ?? [],
                head: head!,
                indexFile: tempIndexPath,
                env: commitEnv,
                indexConfig,
              });
        const previousTree = claimed?.tree;
        if (headExists && previousTree === undefined) {
          const reusedIndex = yield* Effect.gen(function* () {
            const userIndexPath =
              indexPath ??
              (yield* execute({
                operation,
                cwd: input.cwd,
                args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
              })).stdout.trim();
            const { mtime } = yield* fileSystem.stat(userIndexPath);
            if (Option.isNone(mtime)) return false;
            // Stay below the source timestamp even if Date rounded up, preserving Git's racy check.
            const indexTime = Math.floor((mtime.value.getTime() - 1) / 1000);
            if (indexTime <= 0) return false;
            const ready = prepared;
            if (
              ready &&
              ready.cwd === input.cwd &&
              ready.indexPath === userIndexPath &&
              ready.head === head &&
              ready.config === config.stdout &&
              captureIndex !== undefined &&
              !input.rebuildIndex &&
              ready.checksum === (yield* captureIndexes.checksum(userIndexPath))
            ) {
              yield* fileSystem.writeFile(tempIndexPath, ready.bytes);
              const at = Math.min(indexTime, ready.indexTime);
              yield* fileSystem.utimes(tempIndexPath, at, at);
              yield* Effect.annotateCurrentSpan("checkpoint.prepared", true);
              return true;
            }
            yield* fileSystem.copyFile(userIndexPath, tempIndexPath);
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [...indexConfig, "read-tree", "--reset", "HEAD"],
              env: commitEnv,
            });
            // read-tree can rewrite the index, so restore its racy timestamp afterward.
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            if (!sparseCheckout && (yield* readIndexFlags(tempIndexPath)) === false) return true;
            // Manually flagged entries hide edits from add -A, so they are re-added below
            // with no stat cache. Every other entry keeps its stat data and is not rehashed.
            let fallback = false;
            let flaggedBytes = 0;
            let recordStart = true;
            let collect: "flagged" | "skipped" | undefined;
            let record: Uint8Array[] = [];
            const flagged: string[] = [];
            const skipped: string[] = [];
            yield* vcsProcess.run({
              operation,
              command: "git",
              cwd: input.cwd,
              args: [...indexConfig, "ls-files", "--full-name", "--sparse", "--stage", "-v", "-z"],
              env: commitEnv,
              maxOutputBytes: 4_096,
              outputMode: "truncate",
              // Only tags and flagged or skip-worktree records matter; scan NUL-delimited records.
              onStdoutChunk: (chunk) => {
                let start = 0;
                while (start < chunk.length && !fallback) {
                  const end = chunk.indexOf(0, start);
                  if (recordStart) {
                    const tag = chunk[start]!;
                    record = [];
                    // Sparse skip-worktree bits are expected; only in-cone ones are manual.
                    collect =
                      tag === 83 && sparseCheckout
                        ? "skipped"
                        : (tag >= 97 && tag <= 122) || tag === 83
                          ? "flagged"
                          : undefined;
                    // index-info cannot keep skip-worktree while dropping assume-unchanged.
                    if (tag === 115 && sparseCheckout) fallback = true;
                  }
                  if (collect !== undefined && !fallback) {
                    const piece = chunk.subarray(start, end === -1 ? undefined : end);
                    record.push(Buffer.from(piece));
                    if (
                      collect === "flagged" &&
                      (flaggedBytes += piece.length) > FLAGGED_INDEX_ENTRIES_MAX_BYTES
                    )
                      fallback = true;
                    if (end !== -1 && !fallback) {
                      const full = Buffer.concat(record);
                      record = [];
                      // Sparse directory entries stay collapsed.
                      if (collect === "flagged" || full.at(-1) !== 47) {
                        // Drop the "<tag> " prefix, leaving index-info's "<mode> <oid> <stage>\t<path>".
                        const entry = full.subarray(2);
                        if (!NodeBuffer.isUtf8(entry)) fallback = true;
                        else
                          (collect === "flagged" ? flagged : skipped).push(entry.toString("utf8"));
                      }
                    }
                  }
                  recordStart = end !== -1;
                  if (!recordStart) break;
                  start = end + 1;
                }
              },
            });
            if (fallback) return false;
            if (skipped.length > 0) {
              const paths = skipped.map((entry) => entry.slice(entry.indexOf("\t") + 1));
              const stdin = paths.join("\0") + "\0";
              // check-rules echoes a subset of its input, so the input size bounds its output.
              const rules = yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "sparse-checkout", "check-rules", "-z"],
                stdin,
                env: commitEnv,
                maxOutputBytes: Buffer.byteLength(stdin),
                outputMode: "error",
              });
              const selected = new Set(rules.stdout.split("\0"));
              skipped.forEach((entry, index) => {
                if (selected.has(paths[index]!)) flagged.push(entry);
              });
            }
            if (flagged.length > 0) {
              // Flagged gitlinks keep the fresh-index behaviour rather than a guessed one.
              if (flagged.some((entry) => entry.startsWith("160000 "))) return false;
              yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "update-index", "-z", "--index-info"],
                stdin: flagged.join("\0") + "\0",
                env: commitEnv,
              });
              yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            }
            return true;
          }).pipe(Effect.orElseSucceed(() => false));
          if (!reusedIndex) {
            if (sparseCheckout) {
              const cone = yield* execute({
                operation,
                cwd: input.cwd,
                args: ["config", "--bool", "core.sparseCheckoutCone"],
                allowNonZeroExit: true,
              });
              // Rebuilding a non-cone index loses exclusions; do not publish false deletions.
              if (cone.stdout.trim() !== "true") {
                return yield* new VcsProcessExitError({
                  operation,
                  command: "git read-tree",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Cannot rebuild a checkpoint index for non-cone sparse checkout.",
                });
              }
            }
            yield* cleanupTempIndex(false);
            yield* execute({
              operation,
              cwd: input.cwd,
              args: sparseCheckout
                ? [...indexConfig, "-c", "index.sparse=true", "read-tree", "--reset", "HEAD"]
                : [...indexConfig, "read-tree", "HEAD"],
              env: commitEnv,
            });
          }
        }

        const ignoreCaseValue = CheckpointCaptureIndex.lastConfigValue(
          config.stdout,
          "core.ignorecase",
        );
        const ignoreCase =
          ignoreCaseValue !== undefined && CheckpointCaptureIndex.gitBool(ignoreCaseValue);
        const stagedDiffArgs = (filter: string) => [
          "-c",
          "core.quotePath=true",
          // Not --no-relative, which Git before 2.28 rejects.
          "-c",
          "diff.relative=false",
          "diff",
          "--cached",
          "--raw",
          "--no-abbrev",
          "--no-renames",
          "--ignore-submodules=none",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ita-visible-in-index",
          `--diff-filter=${filter}`,
          "--",
          ".",
          ...excludedPathspecs(input.excludePaths),
        ];
        // Rebuilding or claiming can omit staged-only additions (e.g. git add -f on an ignored
        // file) that git add -A would skip and git restore --staged would then delete.
        const needsStagedAdditions = workspaceIgnored
          ? true
          : yield* Effect.gen(function* () {
              let userIndexPath = indexPath;
              if (userIndexPath === undefined) {
                // Only a .git directory surely holds the index; a .git file's target may be a path
                // this process cannot parse, so Git is asked instead.
                const gitDirectory = path.join(input.cwd, ".git");
                if ((yield* fileSystem.stat(gitDirectory)).type !== "Directory") return null;
                userIndexPath = path.join(gitDirectory, "index");
              }
              const userSize = yield* fileSystem.stat(userIndexPath).pipe(
                Effect.map((info): bigint | null => info.size),
                Effect.catchIf(
                  (cause) => cause.reason._tag === "NotFound",
                  () => Effect.succeed(null),
                ),
              );
              if (userSize === null) return false;
              if (userSize > IN_PROCESS_INDEX_DIFF_MAX_BYTES) return null;
              const userBytes = yield* fileSystem.readFile(userIndexPath);
              // Not an index, so Git can read no staged path from it either.
              if (Buffer.from(userBytes.subarray(0, 4)).toString("latin1") !== "DIRC") return false;
              if (!headExists && previousTree === undefined) {
                return indexHasAdditionalEntries(userBytes, null, { prefix, ignoreCase });
              }
              const baseSize = (yield* fileSystem.stat(tempIndexPath)).size;
              if (baseSize > IN_PROCESS_INDEX_DIFF_MAX_BYTES) return null;
              const baseBytes = yield* fileSystem.readFile(tempIndexPath);
              return indexHasAdditionalEntries(userBytes, baseBytes, { prefix, ignoreCase });
            }).pipe(
              Effect.orElseSucceed(() => null),
              // Git answers for an index this process cannot compare. Usually nothing is staged that
              // HEAD lacks, and listing a large repository's ignored paths costs ten times as much.
              Effect.filterOrElse(
                (needed) => needed !== null,
                () =>
                  execute({
                    operation,
                    cwd: input.cwd,
                    args: stagedDiffArgs("A"),
                    env: { GIT_OPTIONAL_LOCKS: "0" },
                    maxOutputBytes: 1,
                    outputMode: "truncate",
                  }).pipe(Effect.map((staged) => staged.stdout.length > 0)),
              ),
              Effect.orElseSucceed(() => true),
            );

        if (needsStagedAdditions) {
          // HEAD omits staged-only paths. Seed just this workspace's additions—only ignored ones
          // outside ignored workspaces so case-only renames do not collide and sparse indexes
          // stay collapsed.
          // core.quotePath keeps both listings ASCII, so a chunk boundary cannot split a character.
          const streamLines = (args: ReadonlyArray<string>, onLine: (line: string) => void) => {
            let pending = "";
            return vcsProcess
              .run({
                operation,
                command: "git",
                cwd: input.cwd,
                args,
                env: { GIT_OPTIONAL_LOCKS: "0" },
                maxOutputBytes: 1,
                outputMode: "truncate",
                onStdoutChunk: (chunk) => {
                  const lines = (pending + Buffer.from(chunk).toString("latin1")).split("\n");
                  pending = lines.pop() ?? "";
                  lines.forEach(onLine);
                },
              })
              .pipe(Effect.andThen(Effect.sync(() => onLine(pending))));
          };
          // Git cannot read a corrupt index either, so it stages nothing to keep; the scratch
          // index built from HEAD still captures the files.
          const whenIndexUnreadable =
            (onUnreadable: () => void) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.catchIf(Schema.is(VcsProcessExitError), (error) =>
                  execute({
                    operation,
                    cwd: input.cwd,
                    args: ["ls-files", "--cached", "-z", "--", ":(exclude,top)*"],
                    env: { GIT_OPTIONAL_LOCKS: "0" },
                    allowNonZeroExit: true,
                    maxOutputBytes: 1,
                    outputMode: "truncate",
                  }).pipe(
                    Effect.flatMap((probe) =>
                      probe.exitCode === 0 ? Effect.fail(error) : Effect.sync(onUnreadable),
                    ),
                  ),
                ),
              );
          let ignoredPaths: Set<string> | undefined;
          if (!workspaceIgnored) {
            // Lists committed ignored paths too, so it streams rather than buffering.
            const paths = new Set<string>();
            ignoredPaths = paths;
            yield* streamLines(
              [
                "-c",
                "core.quotePath=true",
                "ls-files",
                "--cached",
                "--ignored",
                "--exclude-standard",
                "--full-name",
                "--",
                ".",
                ...excludedPathspecs(input.excludePaths),
              ],
              (line) => {
                if (line.length > 0) paths.add(line);
              },
            ).pipe(whenIndexUnreadable(() => paths.clear()));
          }
          if (ignoredPaths === undefined || ignoredPaths.size > 0) {
            const decodePath = (quoted: string) => {
              if (!quoted.startsWith('"')) return quoted;
              const decoded = unquoteGitPatchPath(quoted);
              return decoded.includes("\uFFFD") ? null : decoded;
            };
            const ignoredFolded =
              ignoreCase && ignoredPaths !== undefined
                ? new Set(
                    [...ignoredPaths].flatMap((quoted) => {
                      const decoded = decodePath(quoted);
                      return decoded === null ? [] : [foldAsciiCase(decoded)];
                    }),
                  )
                : undefined;
            const additions: Array<{
              readonly mode: string;
              readonly oid: string;
              readonly quoted: string;
              readonly decoded: string | null;
            }> = [];
            const deletions: Array<{
              readonly oid: string;
              readonly quoted: string;
              readonly decoded: string | null;
            }> = [];
            const collect = (line: string) => {
              const added = /^:000000 ([0-7]{6}) 0+ ([0-9a-f]+) A\t(.*)$/.exec(line);
              if (added !== null) {
                const [, mode = "", oid = "", quoted = ""] = added;
                if (ignoredPaths !== undefined && !ignoredPaths.has(quoted)) return;
                additions.push({ mode, oid, quoted, decoded: decodePath(quoted) });
                return;
              }
              if (!ignoreCase) return;
              const deleted = /^:[0-7]{6} 000000 ([0-9a-f]+) 0+ D\t(.*)$/.exec(line);
              if (deleted === null) return;
              const [, oid = "", quoted = ""] = deleted;
              const decoded = decodePath(quoted);
              if (
                ignoredFolded !== undefined &&
                (decoded === null || !ignoredFolded.has(foldAsciiCase(decoded)))
              )
                return;
              deletions.push({ oid, quoted, decoded });
            };
            const diffArgs = stagedDiffArgs(ignoreCase ? "AD" : "A");
            if (ignoredPaths === undefined) {
              yield* execute({
                operation,
                cwd: input.cwd,
                args: diffArgs,
                env: { GIT_OPTIONAL_LOCKS: "0" },
                maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
                outputMode: "error",
              }).pipe(
                Effect.map((diff) => diff.stdout.split("\n").forEach(collect)),
                whenIndexUnreadable(() => undefined),
              );
            } else {
              // Stream so a large import of ordinary files is never buffered; only ignored ones are kept.
              yield* streamLines(diffArgs, collect);
            }
            if (additions.length > 0) {
              const updates: Array<string> = [];
              if (deletions.length > 0) {
                const seededFolded = new Set(
                  additions.flatMap((entry) =>
                    entry.decoded === null ? [] : [foldAsciiCase(entry.decoded)],
                  ),
                );
                for (const entry of deletions) {
                  if (entry.decoded !== null && seededFolded.has(foldAsciiCase(entry.decoded))) {
                    updates.push(`0 ${entry.oid}\t${entry.quoted}`);
                  }
                }
              }
              for (const entry of additions) {
                updates.push(`${entry.mode} ${entry.oid}\t${entry.quoted}`);
              }
              // Restore the scratch index's mtime after update-index so Git's racy check stays intact.
              const indexTime = yield* fileSystem.stat(tempIndexPath).pipe(
                Effect.map((info) =>
                  Option.match(info.mtime, {
                    onNone: () => 0,
                    onSome: (mtime) => Math.floor(mtime.getTime() / 1000),
                  }),
                ),
                Effect.orElseSucceed(() => 0),
              );
              // Git's quoted paths round-trip through index-info, including non-UTF-8 names.
              yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "-c", "index.sparse=false", "update-index", "--index-info"],
                stdin: `${updates.join("\n")}\n`,
                env: commitEnv,
              });
              if (indexTime > 0) {
                yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime).pipe(Effect.ignore);
              }
            }
          }
        }
        if (workspaceIgnored) {
          const tracked = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...indexConfig, "ls-files", "--cached", "-z", "--", "."],
            env: commitEnv,
            maxOutputBytes: 1,
            outputMode: "truncate",
          });
          if (!tracked.stdoutTruncated) {
            return yield* new VcsUnsupportedOperationError({
              operation,
              kind: "git",
              detail: "The workspace directory is ignored by its Git repository.",
            });
          }
        }

        // Git writers have exited; bound publication by fanout directory.
        const publishObjects = fileSystem.readDirectory(privateObjects).pipe(
          Effect.flatMap((directories) =>
            Effect.forEach(
              directories.filter(
                (directory) => directory === "pack" || /^[0-9a-f]{2}$/.test(directory),
              ),
              (directory) =>
                Effect.gen(function* () {
                  const source = path.join(privateObjects, directory);
                  const destination = path.join(sharedObjects, directory);
                  // Most fanouts already exist; avoid constructing an EEXIST error
                  // for each of them on every capture. mkdir still handles the race.
                  if (!(yield* fileSystem.exists(destination)))
                    yield* fileSystem.makeDirectory(destination).pipe(
                      Effect.andThen(
                        Effect.gen(function* () {
                          // Git has already applied core.sharedRepository to the source.
                          // chmod bypasses umask, but never changes a pre-existing bucket.
                          const { mode } = yield* fileSystem.stat(source);
                          yield* fileSystem.chmod(destination, mode & 0o7777);
                        }),
                      ),
                      Effect.catchIf(
                        (cause) => cause.reason._tag === "AlreadyExists",
                        () => Effect.void,
                      ),
                      Effect.uninterruptible,
                    );
                  const names = yield* fileSystem.readDirectory(source);
                  // Per-object spans would swamp the capture span for large workspaces.
                  const linkObject = Effect.fnUntraced(function* (name: string) {
                    const from = path.join(source, name);
                    const to = path.join(destination, name);
                    yield* fileSystem.link(from, to).pipe(
                      Effect.catchIf(
                        (cause) =>
                          cause.reason._tag === "PermissionDenied" ||
                          cause.reason._tag === "Unknown",
                        () =>
                          Effect.gen(function* () {
                            if (yield* fileSystem.exists(to)) return;
                            // Git also falls back to rename without hardlinks; identical object names are interchangeable.
                            yield* fileSystem.rename(from, to);
                          }),
                      ),
                      Effect.catchIf(
                        (cause) => cause.reason._tag === "AlreadyExists",
                        () => Effect.void,
                      ),
                    );
                  });
                  if (directory !== "pack") {
                    yield* Effect.forEach(
                      names.filter((name) => /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/.test(name)),
                      linkObject,
                      { discard: true },
                    );
                    return;
                  }
                  const files = new Set(names);
                  for (const name of names) {
                    if (!/^pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.pack$/.test(name)) continue;
                    const base = name.slice(0, -5);
                    if (!files.has(`${base}.idx`)) continue;
                    // Link metadata before the pack so an I/O error cannot strand a
                    // large unindexed pack. Defer cancellation across this short group
                    // of links. Never roll back shared links: a concurrent writer may
                    // already depend on them. Ref publication still happens last.
                    yield* Effect.forEach(
                      [".keep", ".promisor", ".rev", ".idx", ".pack"]
                        .map((extension) => `${base}${extension}`)
                        .filter((file) => files.has(file)),
                      linkObject,
                      { discard: true },
                    ).pipe(Effect.uninterruptible);
                  }
                }),
              { concurrency: 16, discard: true },
            ),
          ),
          Effect.mapError(
            (cause) =>
              new VcsCheckpointStorageError({ operation, cwd: input.cwd, stage: "publish", cause }),
          ),
        );

        const addFiles = (exclusions: ReadonlyArray<string>, ignoreErrors: boolean) =>
          gitCommand(
            vcsProcess,
            operation,
            input.cwd,
            [
              ...indexConfig,
              ...durableWrite,
              ...longPaths,
              // safecrlf=true refuses LF files under CRLF conversion; capture them as Git's default does.
              "-c",
              "core.safecrlf=false",
              "add",
              // Unreadable files keep their indexed version and unreadable new files are left out.
              ...(ignoreErrors ? ["--ignore-errors"] : []),
              ...(sparseCheckout ? ["--sparse"] : []),
              // add -A rejects ignored directories even when they contain tracked files.
              workspaceIgnored ? "-u" : "-A",
              "--",
              ".",
              ...exclusionPathspecs,
              ...excludeDeviceFiles(input.cwd),
              ...exclusions,
            ],
            {
              env: commitEnv,
              ...(preparing ? { timeoutMs: CHECKPOINT_PREPARATION_TIMEOUT_MS } : {}),
              classifyFailure: (stderr) => {
                if (hostPlatform !== "win32") return null;
                const known = deviceNamesByFolder.get(input.cwd);
                const devices = stderr
                  .split(/["'/\n]/)
                  .flatMap((name) => windowsDeviceName(name) ?? [])
                  .filter((device) => !known?.has(device));
                if (devices.length > 0) {
                  deviceNamesByFolder.set(input.cwd, new Set([...(known ?? []), ...devices]));
                }
                return null;
              },
            },
          );
        // Git stops at the first file it cannot open, so each try can find one more device name.
        const addFilesWithoutDevices = (
          exclusions: ReadonlyArray<string>,
          ignoreErrors: boolean,
        ): ReturnType<typeof addFiles> =>
          Effect.suspend(() => {
            const known = deviceNamesByFolder.get(input.cwd);
            return addFiles(exclusions, ignoreErrors).pipe(
              Effect.catchIf(
                (error) =>
                  error._tag === "VcsProcessExitError" &&
                  deviceNamesByFolder.get(input.cwd) !== known,
                () => addFilesWithoutDevices(exclusions, ignoreErrors),
              ),
            );
          });
        const stageFiles = (exclusions: ReadonlyArray<string>, ignoreErrors = false) =>
          addFilesWithoutDevices(exclusions, ignoreErrors).pipe(
            Effect.tapErrorTag("VcsProcessTimeoutError", () =>
              Effect.sync(() => {
                input.onStagingTimeout?.(
                  capture
                    .once({
                      cwd: input.cwd,
                      checkpointRef: input.checkpointRef,
                      ...(input.excludePaths ? { excludePaths: input.excludePaths } : {}),
                      prepareObjectsIn: gitCommonDir,
                      // The kept index is what staging just timed out on.
                      rebuildIndex: true,
                    })
                    .pipe(
                      Effect.catchTags({ StaleCaptureIndex: (error) => Effect.die(error) }),
                      Effect.asVoid,
                    ),
                );
              }),
            ),
            // With --ignore-errors, exit 1 only reports the files it skipped.
            Effect.catchIf(
              (error) =>
                ignoreErrors && error._tag === "VcsProcessExitError" && error.exitCode === 1,
              () => Effect.void,
            ),
          );
        const headMoves = yield* Fiber.join(moves);
        const lastMove = headMoves.at(0);
        // Moves share a second, so the mark also counts how many of that second it has seen.
        const headMark =
          lastMove !== undefined && lastMove.to === head
            ? `${lastMove.at} ${headMoves.filter((move) => move.at === lastMove.at).length}`
            : undefined;

        yield* stageFiles([]).pipe(
          Effect.catchTags({
            VcsProcessExitError: (error) =>
              Effect.gen(function* () {
                // Recovery keeps indexed versions of unreadable files, which must be HEAD's.
                if (previousTree !== undefined) {
                  return yield* new CheckpointCaptureIndex.StaleCaptureIndex();
                }
                // Git cannot stage uncommitted embedded repos; scan for them only after staging fails.
                const untracked = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [
                    ...longPaths,
                    "ls-files",
                    "--others",
                    "--exclude-standard",
                    "-z",
                    "--",
                    ".",
                  ],
                  env: commitEnv,
                  maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
                });
                if (untracked.stdoutTruncated) return yield* error;
                const candidates = splitNullSeparatedGitStdoutPaths(untracked).filter((entry) =>
                  entry.endsWith("/"),
                );
                if (candidates.length > CHECKPOINT_RECOVERY_MAX_CANDIDATES) return yield* error;
                const nestedRepoEnv: NodeJS.ProcessEnv = {
                  ...hostEnv,
                  GIT_DIR: undefined,
                  GIT_WORK_TREE: undefined,
                  GIT_COMMON_DIR: undefined,
                  GIT_INDEX_FILE: undefined,
                  GIT_OBJECT_DIRECTORY: undefined,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
                  GIT_QUARANTINE_PATH: undefined,
                };
                const exclusions: Array<string> = [];
                for (const entry of candidates) {
                  const nestedCwd = path.join(input.cwd, entry);
                  if (
                    (yield* fileSystem
                      .exists(path.join(nestedCwd, ".git"))
                      .pipe(Effect.mapError(() => error))) &&
                    !(yield* hasHeadCommit(nestedCwd, nestedRepoEnv))
                  ) {
                    exclusions.push(`:(exclude,literal)${entry}`);
                  }
                }
                return yield* stageFiles(exclusions, true);
              }).pipe(
                Effect.timeoutOrElse({
                  duration: preparing
                    ? CHECKPOINT_PREPARATION_TIMEOUT_MS
                    : CHECKPOINT_RECOVERY_TIMEOUT,
                  orElse: () => Effect.fail(error),
                }),
              ),
          }),
        );

        // Files can change while preparing, so only a new capture at a turn boundary may write a
        // ref. The index is safe to keep: that capture checks its stat data against the files.
        if (preparing) {
          if (captureIndex === undefined) {
            yield* publishObjects;
            return null;
          }
          const tree = (yield* execute({
            operation,
            cwd: input.cwd,
            args: [...indexConfig, ...durableWrite, "write-tree"],
            env: commitEnv,
          })).stdout.trim();
          // A capture trusting this index does not filter its files again, so their Git LFS
          // objects have to be stored now.
          yield* publishLfsObjects;
          yield* publishObjects;
          yield* captureIndexes.save({ ...captureIndex, indexFile: tempIndexPath, tree });
          return null;
        }

        const replaced =
          input.beforeRestoring === undefined
            ? []
            : yield* listReplacedPaths({
                cwd: input.cwd,
                prefix,
                target: input.beforeRestoring,
                scope: [".", ...excludedPathspecs(input.excludePaths)],
                ignoreCase,
                env: commitEnv,
              });
        if (replaced.length > 0) {
          yield* execute({
            operation,
            cwd: input.cwd,
            args: [
              ...indexConfig,
              ...durableWrite,
              ...longPaths,
              "-c",
              "core.safecrlf=false",
              "add",
              "--force",
              ...(sparseCheckout ? ["--sparse"] : []),
              "--pathspec-from-file=-",
            ],
            env: commitEnv,
            stdin: replaced
              .map((quoted) =>
                quoted.replace(
                  /^"?/,
                  (start) => `${start}:(top,literal${ignoreCase ? ",icase" : ""})`,
                ),
              )
              .map((line) => `${line}\n`)
              .join(""),
          });
        }

        // A claim can repair entries and add always rescans the workspace. Only the exact
        // index that wrote the saved tree can still use it, including after those repairs.
        const treeOid =
          claimed?.checksum && claimed.checksum === (yield* captureIndexes.checksum(tempIndexPath))
            ? claimed.tree
            : (yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, ...durableWrite, "write-tree"],
                env: commitEnv,
              })).stdout.trim();
        if (treeOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git write-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git write-tree returned an empty tree oid.",
          });
        }
        const treeWrittenAt = yield* Clock.currentTimeMillis;
        // Git converts a file whose stat is unchanged by the rules it was first hashed under.
        if (
          previousTree !== undefined &&
          previousTree !== treeOid &&
          (yield* captureIndexes.attributesChanged({
            cwd: input.cwd,
            previousTree,
            tree: treeOid,
            env: commitEnv,
          }))
        ) {
          return yield* new CheckpointCaptureIndex.StaleCaptureIndex();
        }
        // Hard-linked now: the branch-switch start below rewrites the scratch index.
        const keptIndex =
          captureIndex === undefined
            ? false
            : yield* fileSystem.link(tempIndexPath, keptIndexPath).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );

        // Read once: it is both where a branch switch is replayed from and the turn's range.
        const previousCheckpointRef = input.previousCheckpointRef;
        const previous =
          previousCheckpointRef === undefined
            ? null
            : yield* execute({
                operation,
                cwd: input.cwd,
                args: [
                  "-c",
                  "log.showSignature=false",
                  "log",
                  "--no-walk",
                  "--format=%H %T %ct %P%n%B",
                  `${previousCheckpointRef}^{commit}`,
                ],
                allowNonZeroExit: true,
              }).pipe(
                Effect.map((result) => {
                  if (result.exitCode !== 0) return null;
                  const [commit = "", tree = "", capturedAt = "", head = ""] = result.stdout
                    .slice(0, result.stdout.indexOf("\n"))
                    .split(" ");
                  return commit === "" || tree === ""
                    ? null
                    : { commit, tree, capturedAt, head, message: result.stdout };
                }),
                Effect.catch((cause) =>
                  Effect.logWarning("previous checkpoint lookup failed", {
                    cwd: input.cwd,
                    checkpointRef: previousCheckpointRef,
                    errorTag: cause._tag,
                  }).pipe(Effect.as(null)),
                ),
              );

        // Switching branches rewrites files the turn never wrote, and only HEAD's reflog tells a
        // switch from a reset. The trailer marks where that reflog stood for the next checkpoint.
        const turnStart =
          headMark === undefined || previous === null
            ? null
            : yield* Effect.gen(function* () {
                const { commit, tree, capturedAt, head: previousHead } = previous;
                const [, markedAt, markedCount] =
                  HEAD_MARK_TRAILER_PATTERN.exec(previous.message) ?? [];
                const oldestMarked = headMoves.findLastIndex((move) => move.at === markedAt);
                // -1 when the scan ended inside the marked second, so the count cannot be placed.
                const since =
                  oldestMarked === HEAD_MOVES_SCAN_LIMIT - 1
                    ? -1
                    : oldestMarked - Number(markedCount) + 1;
                if (headMoves[since]?.to !== previousHead) return null;
                const switches = headMoves
                  .slice(0, since)
                  .map((move, index) => ({ ...move, from: headMoves[index + 1]!.to }))
                  .filter(
                    (move) =>
                      move.reason.startsWith("checkout: moving from ") && move.from !== move.to,
                  )
                  .toReversed();
                const landedOn = switches.at(-1)?.to;
                if (landedOn === undefined) return null;

                yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [...indexConfig, "-c", "index.sparse=false", "read-tree", tree],
                  env: commitEnv,
                });
                for (const { from, to } of switches) {
                  const changes = yield* execute({
                    operation,
                    cwd: input.cwd,
                    args: [
                      "-c",
                      "core.quotePath=true",
                      "diff-tree",
                      "-r",
                      "--no-renames",
                      from,
                      to,
                    ],
                    maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
                    outputMode: "error",
                  });
                  // A switch succeeds only where the files it replaces were unmodified, so each
                  // changed path takes the destination's version. Mode 000000 drops the path.
                  const entries = changes.stdout
                    .split("\n")
                    // A switch leaves a submodule's own checkout where it was.
                    .filter((line) => line !== "" && !/^:(?:160000 |[0-7]{6} 160000 )/.test(line))
                    .map((line) =>
                      line.replace(
                        /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) [A-Z]\t/,
                        "$1 $2\t",
                      ),
                    );
                  if (entries.length === 0) continue;
                  yield* execute({
                    operation,
                    cwd: input.cwd,
                    args: [
                      ...indexConfig,
                      "-c",
                      "index.sparse=false",
                      "update-index",
                      "--index-info",
                    ],
                    stdin: `${entries.join("\n")}\n`,
                    env: commitEnv,
                  });
                }
                const startTree = (yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [...indexConfig, ...durableWrite, "write-tree"],
                  env: commitEnv,
                })).stdout.trim();
                if (startTree === "" || startTree === tree) return null;
                const startCommit = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [
                    ...durableWrite,
                    "commit-tree",
                    startTree,
                    "-p",
                    landedOn,
                    "-p",
                    commit,
                    "-m",
                    `t3 checkpoint turn start ref=${input.checkpointRef}`,
                  ],
                  // listAuthoredPaths reads commits newer than the start as the turn's own.
                  env: { ...commitEnv, GIT_COMMITTER_DATE: `${capturedAt} +0000` },
                });
                const startOid = startCommit.stdout.trim();
                return startOid === "" ? null : { commit: startOid, tree: startTree, landedOn };
              }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("checkpoint branch switch turn start failed", {
                    cwd: input.cwd,
                    checkpointRef: input.checkpointRef,
                    cause: String(cause),
                  }).pipe(Effect.as(null)),
                ),
              );

        const message = checkpointMessage(
          input.checkpointRef,
          treeWrittenAt,
          headMark,
          fingerprint,
        );
        // Git before 2.31 leaves `head` unread; a range names the parent the commit got.
        const parentHead =
          !headExists || head !== undefined
            ? (head ?? "")
            : previous === null
              ? ""
              : ((yield* resolveHeadCommit(input.cwd)) ?? "");
        // HEAD is the first parent so listAuthoredPaths can see how HEAD moved between checkpoints.
        const commitTreeResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            ...durableWrite,
            "commit-tree",
            treeOid,
            ...(headExists ? ["-p", parentHead || "HEAD"] : []),
            ...(turnStart === null ? [] : ["-p", turnStart.commit]),
          ],
          stdin: message,
          env: commitEnv,
        });
        const commitOid = commitTreeResult.stdout.trim();
        if (commitOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git commit-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git commit-tree returned an empty commit oid.",
          });
        }

        yield* publishLfsObjects;
        yield* publishObjects;

        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...durableWrite, ...updateRef, input.checkpointRef, commitOid],
        });
        // A later capture must not start from an index that tracks ignored files.
        if (captureIndex !== undefined && keptIndex && replaced.length === 0) {
          yield* captureIndexes.save({
            ...captureIndex,
            indexFile: keptIndexPath,
            tree: treeOid,
          });
        }
        if (previous === null) return null;
        // A turn start is committed at the previous checkpoint's time, after `landedOn`.
        return {
          from: turnStart?.commit ?? previous.commit,
          to: commitOid,
          fromCapturedAt: previous.capturedAt,
          startHead: turnStart?.landedOn ?? previous.head,
          endHead: parentHead,
          unchanged: treeOid === (turnStart?.tree ?? previous.tree),
        } satisfies VcsDriver.VcsCheckpointRange;
      }).pipe(
        Effect.ensuring(
          cleanupTempIndex(true).pipe(
            Effect.ensuring(
              Effect.sync(() => tempIndexFiles.forEach((f) => activeScratch.delete(f))),
            ),
          ),
        ),
      );

      if (preparing) return null;

      // The tree records only each submodule's HEAD, so submodules keep their own ref.
      const hasSubmodules =
        topLevel === undefined ||
        (yield* fileSystem
          .exists(path.join(topLevel, ".gitmodules"))
          .pipe(Effect.orElseSucceed(() => true)));
      if (!hasSubmodules) return range;
      // A submodule that cannot be captured drops its ref, so restore leaves it alone.
      yield* listSubmodules(input.cwd).pipe(
        Effect.flatMap((submodules) =>
          Effect.forEach(
            submodules,
            (cwd) =>
              Effect.sync(() => input.onSubmodule?.(cwd)).pipe(
                Effect.andThen(
                  checkpoints.captureCheckpoint({
                    cwd,
                    checkpointRef: input.checkpointRef,
                    ...(input.beforeRestoring === undefined
                      ? {}
                      : { beforeRestoring: input.beforeRestoring }),
                    ...(input.onSubmodule === undefined ? {} : { onSubmodule: input.onSubmodule }),
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("submodule checkpoint capture failed", { cwd, cause }).pipe(
                    Effect.andThen(
                      checkpoints
                        .deleteCheckpointRefs({ cwd, checkpointRefs: [input.checkpointRef] })
                        .pipe(Effect.ignore),
                    ),
                  ),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("submodule checkpoint capture failed", { cwd: input.cwd, cause }),
        ),
      );
      return range;
    }, Effect.scoped),
  };

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    prepareCheckpoint,
    // A kept index that turns out stale costs one more capture, rebuilt as before.
    captureCheckpoint: (input) =>
      capture.once(input).pipe(
        Effect.catchTags({
          StaleCaptureIndex: () => capture.once({ ...input, rebuildIndex: true }),
        }),
        // Without a kept index nothing can be stale.
        Effect.catchTags({ StaleCaptureIndex: (error) => Effect.die(error) }),
      ),

    resolveCleanHead: Effect.fn("GitVcsDriver.checkpoints.resolveCleanHead")(function* (cwd) {
      // One status reads both, so a moving HEAD cannot pair one commit with another's cleanliness.
      const status = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveCleanHead",
        cwd,
        args: [
          "-c",
          "core.fsmonitor=false",
          "status",
          "--porcelain=v2",
          "--branch",
          "--no-ahead-behind",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ],
        // A status that refreshes the index would take the lock a user's Git command needs.
        env: { GIT_OPTIONAL_LOCKS: "0" },
        maxOutputBytes: 4_096,
        outputMode: "truncate",
      });
      if (status.stdoutTruncated) return null;
      const lines = status.stdout.split("\n").filter((line) => line.length > 0);
      if (lines.some((line) => !line.startsWith("# "))) return null;
      const head = lines.find((line) => line.startsWith("# branch.oid "))?.slice(13);
      if (head === undefined || !/^[0-9a-f]{40,64}$/.test(head)) return null;
      return (yield* hasFlaggedIndexEntries(cwd)) ? null : head;
    }),

    readExternalIgnoreFingerprint: (cwd) =>
      resolveCaptureRepository(cwd).pipe(
        Effect.flatMap((repository) => externalIgnoreFingerprint(cwd, repository)),
        Effect.orElseSucceed(() => null),
      ),

    captureHeadCheckpoint: Effect.fn("GitVcsDriver.checkpoints.captureHeadCheckpoint")(
      function* (input) {
        const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
        // Where HEAD's reflog stood when the folder was seen: the next capture needs the mark to
        // tell a branch switch. Later moves in that same second count only if they end on `head`.
        const capturedAt = input.seenAt ?? (yield* Clock.currentTimeMillis);
        const seenAt = Math.floor(capturedAt / 1000);
        const headMoves = (yield* readHeadMoves(input.cwd)).filter(
          (move) => input.seenAt === undefined || Number(move.at) <= seenAt,
        );
        const lastMove = headMoves.at(0);
        const headMark =
          lastMove !== undefined && lastMove.to === input.head
            ? `${lastMove.at} ${headMoves.filter((move) => move.at === lastMove.at).length}`
            : undefined;
        const fingerprint =
          input.seenAt === undefined
            ? yield* checkpoints.readExternalIgnoreFingerprint!(input.cwd)
            : (input.externalIgnoreFingerprint ?? null);
        const commit = yield* execute({
          operation,
          cwd: input.cwd,
          args: [...durableWrite, "commit-tree", `${input.head}^{tree}`, "-p", input.head],
          stdin: checkpointMessage(input.checkpointRef, capturedAt, headMark, fingerprint),
          env:
            input.seenAt === undefined
              ? checkpointIdentity
              : { ...checkpointIdentity, GIT_COMMITTER_DATE: `@${seenAt} +0000` },
        });
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...durableWrite, ...updateRef, input.checkpointRef, commit.stdout.trim()],
        });
      },
    ),

    hasCheckpointRef: (input) =>
      resolveCheckpointCommit(input.cwd, input.checkpointRef).pipe(
        Effect.map((commit) => commit !== null),
      ),

    checkpointCommittedAt: Effect.fn("GitVcsDriver.checkpoints.checkpointCommittedAt")(
      function* (input) {
        const commit = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);
        if (commit === null) return null;
        const { stdout } = yield* execute({
          operation: "GitVcsDriver.checkpoints.checkpointCommittedAt",
          cwd: input.cwd,
          args: ["rev-list", "--no-walk", "--timestamp", commit],
        });
        return Number.parseInt(stdout, 10) * 1000;
      },
    ),

    copyCheckpointRef: Effect.fn("GitVcsDriver.checkpoints.copyCheckpointRef")(function* (input) {
      const commit = yield* resolveCheckpointCommit(input.cwd, input.fromCheckpointRef);
      if (commit === null || (yield* listSubmodules(input.cwd)).length > 0) return false;
      // Edits and commits made since the source belong in the new checkpoint. A clean folder on
      // the source's own HEAD and files has none; anything else is left to a snapshot.
      const head = yield* checkpoints.resolveCleanHead(input.cwd);
      if (head === null) return false;
      const compared = yield* execute({
        operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
        cwd: input.cwd,
        args: ["rev-parse", `${commit}^1`, `${commit}^{tree}`, `${head}^{tree}`],
        // A source captured before the first commit has no parent.
        allowNonZeroExit: true,
      });
      const [parent, tree, headTree] = compared.stdout.split("\n");
      if (compared.exitCode !== 0 || parent !== head || tree !== headTree) return false;
      const saved = EXTERNAL_IGNORE_PATTERN.exec(yield* readCheckpointBody(input.cwd, commit))?.[1];
      if (saved === undefined || saved === "unknown") return false;
      const current = yield* externalIgnoreFingerprint(
        input.cwd,
        yield* resolveCaptureRepository(input.cwd),
      );
      if (saved !== current) return false;
      return yield* execute({
        operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
        cwd: input.cwd,
        // An empty old value creates the ref only if it is absent.
        args: [...durableWrite, ...updateRef, input.toCheckpointRef, commit, ""],
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.flatMap(resolveCheckpointCommit(input.cwd, input.toCheckpointRef), (existing) =>
            existing === null ? Effect.fail(error) : Effect.succeed(true),
          ),
        ),
      );
    }),

    listCheckpointPaths: Effect.fn("GitVcsDriver.checkpoints.listCheckpointPaths")(
      function* (input) {
        // Without --full-tree, Git lists the folder it runs in, relative to it.
        const listed = yield* execute({
          operation: "GitVcsDriver.checkpoints.listCheckpointPaths",
          cwd: input.cwd,
          args: ["ls-tree", "-r", "-z", "--name-only", input.checkpointRef],
          maxOutputBytes: Number.POSITIVE_INFINITY,
        });
        return new Set(listed.stdout.split("\0").filter((entry) => entry !== ""));
      },
    ),

    checkRestoreIndex,

    prepareRestore: Effect.fn("GitVcsDriver.checkpoints.prepareCheckpointRestore")(
      function* (input) {
        const commit = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);
        if (commit === null)
          return yield* new VcsUnsupportedOperationError({
            operation: VcsDriver.RESTORE_REFUSED_OPERATION,
            kind: "git",
            detail: "The checkpoint changed while preparing to rewind. Try again.",
          });
        return yield* prepareRestoreTree(input, commit);
      },
    ),

    restoreCheckpoint: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpoint")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.restoreCheckpoint";

      let commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);

      if (!commitOid && input.fallbackToHead === true) {
        commitOid = yield* resolveHeadCommit(input.cwd);
      }

      if (!commitOid) {
        return false;
      }
      // Folders with checkpoints of their own are another restore's to change.
      const scope = [".", ...excludedPathspecs(input.excludePaths)];

      const config = yield* readRestoreConfig(input.cwd, operation);
      const sparseCheckout = configBool(config, "core.sparsecheckout");
      const ignoreCase = configBool(config, "core.ignorecase");
      // Restoring away the last tracked file can remove a nested workspace directory.
      const recreateWorkspace = fileSystem.makeDirectory(input.cwd, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new VcsProcessExitError({
              operation,
              command: "git restore",
              cwd: input.cwd,
              exitCode: 0,
              detail: `Could not recreate the checkpoint workspace: ${cause.message}`,
            }),
        ),
      );
      const resetIndex = Effect.gen(function* () {
        // On Windows clean can remove './' and exit 0.
        yield* recreateWorkspace;
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...restoreConfig, "reset", "--quiet", "--", ...scope],
        });
      });
      const listQuoted = (args: ReadonlyArray<string>) =>
        execute({
          operation,
          cwd: input.cwd,
          args: ["-c", "core.quotePath=true", ...args],
          maxOutputBytes: Number.POSITIVE_INFINITY,
        }).pipe(Effect.map(({ stdout }) => stdout.split("\n").filter((line) => line !== "")));
      const pathKey = (quoted: string) => (ignoreCase ? foldAsciiCase(quoted) : quoted);
      const locateIndex = execute({
        operation,
        cwd: input.cwd,
        args: ["rev-parse", "--git-path", "index"],
      }).pipe(Effect.map(({ stdout }) => stdout.replace(/\r?\n$/, "")));
      const checkpointCommitInfo = yield* Effect.cached(
        execute({
          operation,
          cwd: input.cwd,
          args: [
            "-c",
            "log.showSignature=false",
            "log",
            "--no-walk",
            "--format=%ct%n%B",
            commitOid,
          ],
          maxOutputBytes: Number.POSITIVE_INFINITY,
        }).pipe(
          Effect.map(({ stdout }) => {
            const newline = stdout.indexOf("\n");
            const body = newline === -1 ? "" : stdout.slice(newline + 1);
            const capturedAt = CAPTURED_AT_TRAILER_PATTERN.exec(body)?.[1];
            // Older checkpoints use the start of the commit's second to err on the side of unlinking.
            const timestamp =
              capturedAt === undefined ? Number.parseInt(stdout, 10) * 1000 : Number(capturedAt);
            return { timestamp, body };
          }),
        ),
      );
      const checkpointTime = checkpointCommitInfo.pipe(Effect.map(({ timestamp }) => timestamp));
      const removeNewFolderLinks = Effect.fnUntraced(function* (
        quotedPaths: ReadonlyArray<string>,
      ) {
        // Git for Windows can treat the files behind a junction as files in the worktree.
        const candidates = new Set<string>();
        const root = path.resolve(input.cwd);
        const excluded = (input.excludePaths ?? []).map((entry) => path.resolve(root, entry));
        for (const quoted of quotedPaths) {
          let entry = path.resolve(root, unquoteGitPatchPath(quoted));
          while (entry !== root && isWithinRoot(path, entry, root) && !candidates.has(entry)) {
            candidates.add(entry);
            entry = path.dirname(entry);
          }
        }
        const failed = (linkPath: string) => (cause: unknown) =>
          new VcsCheckpointLinkRemovalError({ operation, cwd: input.cwd, linkPath, cause });
        const links = yield* Effect.filter(
          candidates,
          (entry) =>
            fileSystem.lstat(entry).pipe(
              Effect.map((info) => info.type === "SymbolicLink"),
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound" || error.reason._tag === "BadResource",
                () => Effect.succeed(false),
              ),
              Effect.mapError(failed(entry)),
            ),
          { concurrency: 32 },
        );
        if (links.length === 0) return;
        const since = yield* checkpointTime;
        const checkIndexLock = yield* Effect.cached(
          Effect.gen(function* () {
            const index = yield* locateIndex;
            const cwd = yield* fileSystem.realPath(input.cwd);
            if (yield* fileSystem.exists(path.resolve(cwd, `${index}.lock`))) {
              return yield* new VcsProcessExitError({
                operation,
                command: "git restore",
                cwd: input.cwd,
                exitCode: 128,
                detail: VcsProcess.GIT_INDEX_LOCKED_DETAIL,
              });
            }
          }),
        );
        // Visit parents first. An lstat below a detached junction can no longer reach its target.
        for (const link of links.toSorted((a, b) => a.length - b.length)) {
          const info = yield* fileSystem.lstat(link).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.succeed(null),
            ),
            Effect.mapError(failed(link)),
          );
          if (info?.type !== "SymbolicLink") continue;
          const madeAt = Option.getOrUndefined(info.birthtime)?.getTime();
          if (madeAt !== undefined && madeAt > 0 && madeAt < since) continue;
          const isDirectory = yield* fileSystem.stat(link).pipe(
            Effect.map((info) => info.type === "Directory"),
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.succeed(false),
            ),
            Effect.mapError(failed(link)),
          );
          if (!isDirectory) continue;
          if (
            madeAt === undefined ||
            madeAt <= 0 ||
            !Number.isFinite(madeAt) ||
            !Number.isFinite(since)
          ) {
            return yield* failed(link)(
              new Error("The link could not be dated against the checkpoint."),
            );
          }
          if (excluded.some((entry) => isWithinRoot(path, entry, link))) {
            return yield* failed(link)(
              new Error("The link contains a separately restored folder."),
            );
          }
          yield* checkIndexLock.pipe(
            Effect.catchTags({ PlatformError: (cause) => Effect.fail(failed(link)(cause)) }),
          );
          yield* fileSystem.remove(link, { force: true }).pipe(Effect.mapError(failed(link)));
        }
      });
      if (input.preflight !== undefined && input.preflight.commit !== commitOid) {
        input.onPreparationRefused?.();
        return yield* new VcsUnsupportedOperationError({
          operation: VcsDriver.RESTORE_REFUSED_OPERATION,
          kind: "git",
          detail: "The checkpoint changed while preparing to rewind. Try again.",
        });
      }
      const prepared = yield* prepareRestore(
        input,
        commitOid,
        input.preflight?.keepUntracked,
        config,
      ).pipe(Effect.tapError(() => Effect.sync(() => input.onPreparationRefused?.())));
      const now =
        input.keepIgnoreRulesOf === undefined
          ? null
          : yield* resolveCheckpointCommit(input.cwd, input.keepIgnoreRulesOf);
      // Checkpoints record files only, so what is staged now is kept where the restore leaves the
      // file as it is, or where the checkpoint's own version is what is staged. Anything else may
      // be the work being undone.
      let stagedExclusions: ReadonlyArray<string> = [];
      const keepIndex = yield* Effect.gen(function* () {
        if (now === null) return Effect.void;
        const rawDiff = (args: ReadonlyArray<string>) =>
          listQuoted([
            "-c",
            "diff.relative=false",
            "diff",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--ignore-submodules=none",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            ...args,
            "--",
            ...scope,
          ]).pipe(
            Effect.map((lines) =>
              lines.flatMap((line) => {
                const [, mode, oid, status, quoted] =
                  /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])\t(.*)$/.exec(line) ?? [];
                return oid === undefined || quoted === undefined || status === "U"
                  ? []
                  : [{ entry: `${mode} ${oid}`, quoted }];
              }),
            ),
          );
        const staged = yield* rawDiff(["--cached", "--ita-invisible-in-index"]);
        // Relative to the folder, as update-index reads the paths it flags.
        const flagged = (yield* listQuoted(["ls-files", "-v", "--", ...scope])).filter((line) =>
          /^[a-zS]/.test(line),
        );
        if (staged.length === 0 && flagged.length === 0) return Effect.void;
        const changed = staged.length === 0 ? [] : yield* rawDiff([now, commitOid]);
        const changedKeys = new Set(changed.map(({ quoted }) => pathKey(quoted)));
        const restored = new Map(changed.map(({ entry, quoted }) => [quoted, entry]));
        const kept = staged.filter(
          ({ entry, quoted }) =>
            !changedKeys.has(pathKey(quoted)) || restored.get(quoted) === entry,
        );
        if (sparseCheckout && kept.length > 0) {
          const skipped = new Set(
            (yield* listQuoted(["ls-files", "-v", "--full-name", "--", ...scope])).flatMap((line) =>
              /^s/i.test(line) ? [line.slice(2)] : [],
            ),
          );
          stagedExclusions = kept.flatMap(({ quoted }) => (skipped.has(quoted) ? [quoted] : []));
        }
        // Mode 0 removes a path. Removals go first, so a file can take a folder's place.
        const removals = kept.filter(({ entry }) => entry.startsWith("000000 "));
        const additions = kept.filter(({ entry }) => !entry.startsWith("000000 "));
        const updateIndex = (args: ReadonlyArray<string>, lines: ReadonlyArray<string>) =>
          lines.length === 0
            ? Effect.void
            : execute({
                operation,
                cwd: input.cwd,
                args: [...restoreConfig, "update-index", ...args],
                stdin: lines.map((line) => `${line}\n`).join(""),
              });
        return Effect.gen(function* () {
          yield* updateIndex(
            ["--index-info"],
            [...removals, ...additions].map(({ entry, quoted }) => `${entry}\t${quoted}`),
          );
          if (flagged.length === 0) return;
          const tags = new Map(
            (yield* listQuoted(["ls-files", "-v", "--", ...scope])).map((line) => [
              line.slice(2),
              line.slice(0, 1),
            ]),
          );
          // Only the entries that lost the flag: a sparse checkout can exclude most of the index.
          const paths = (flag: RegExp) =>
            flagged.flatMap((line) => {
              const quoted = line.slice(2);
              const tag = tags.get(quoted);
              return flag.test(line) && tag !== undefined && !flag.test(tag) ? [quoted] : [];
            });
          yield* updateIndex(["--assume-unchanged", "--stdin"], paths(/^[a-z]/));
          yield* updateIndex(["--skip-worktree", "--stdin"], paths(/^s/i));
        }).pipe(
          // The files are already back, which is what the rewind promised.
          Effect.catch((cause) =>
            Effect.logWarning("A rewind left a folder's changes unstaged", {
              cwd: input.cwd,
              cause,
            }),
          ),
        );
      });
      // Read before anything changes: which .gitignores the restore changes, and what shows now.
      const ignoreRules = yield* Effect.gen(function* () {
        if (now === null) return null;
        const changed = yield* listQuoted([
          "-c",
          "diff.relative=false",
          "diff",
          "--name-only",
          "--no-renames",
          "--no-ext-diff",
          commitOid,
          now,
          "--",
          ":(glob)**/.gitignore",
          ...excludedPathspecs(input.excludePaths),
        ]);
        if (changed.length === 0) return null;
        const visible = yield* listQuoted([
          "ls-files",
          "--cached",
          "--others",
          "--exclude-standard",
          "--full-name",
          "--",
          ...scope,
        ]);
        return { now, changed, visible: new Set(visible.map(pathKey)) };
      });
      let mutationStarted = false;
      const onSpawn = () => {
        mutationStarted = true;
      };
      // Queued commands preserve user staging; spawned children stop before this scope resets it.
      yield* Effect.addFinalizer((exit) =>
        mutationStarted && Exit.hasInterrupts(exit) ? resetIndex.pipe(Effect.ignore) : Effect.void,
      );
      // git restore deletes staged paths the checkpoint lacks, ignored ones too, and a checkpoint
      // cannot say which ignored files were already there. Unstaged first, new files are left to
      // git clean, which runs under the checkpoint's own ignore rules and spares ignored files.
      const { keepUntracked, unstaged } = prepared;
      const indexLock = yield* restoreIndexLockPath(input.cwd).pipe(
        Effect.tap((lock) => checkRestoreIndex(input.cwd, lock)),
        Effect.tapError(() => Effect.sync(() => input.onPreparationRefused?.())),
      );
      if (hostPlatform === "win32") {
        yield* removeNewFolderLinks(
          yield* listQuoted(["ls-files", "--cached", `--with-tree=${commitOid}`, "--", ...scope]),
        );
      }
      if (unstaged.length > 0) {
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [...restoreConfig, "update-index", "--index-info"],
          // Mode 0 removes the path; quoted paths round-trip, including non-UTF-8 names.
          stdin: unstaged.map(({ oid, quoted }) => `0 ${oid}\t${quoted}\n`).join(""),
          onSpawn,
        });
      }
      const tracked = yield* execute({
        operation,
        cwd: input.cwd,
        args: ["ls-files", "--cached", `--with-tree=${commitOid}`, "-z", "--", ...scope],
        maxOutputBytes: 1,
        outputMode: "truncate",
      });
      // A single byte can decode to an empty string at the start of a non-ASCII path.
      if (tracked.stdoutTruncated) {
        const restore = [
          ...restoreConfig,
          "restore",
          "--source",
          commitOid,
          "--worktree",
          "--staged",
        ];
        // restore leaves skip-worktree paths alone. Outside a sparse checkout every such bit was
        // set by hand and capture recorded the file, so override them all.
        const restoreAll = execute({
          operation,
          cwd: input.cwd,
          args: [
            ...restore,
            ...(sparseCheckout ? [] : ["--ignore-skip-worktree-bits"]),
            ...(stagedExclusions.length === 0 ? ["--", ...scope] : ["--pathspec-from-file=-"]),
          ],
          // A staged entry differs from the checkpoint, so restore would write its excluded file.
          ...(stagedExclusions.length === 0
            ? {}
            : {
                stdin: [
                  ...scope,
                  ...stagedExclusions.map((quoted) =>
                    quoted.replace(/^"?/, (quote) => `${quote}:(exclude,top,literal)`),
                  ),
                ]
                  .map((line) => `${line}\n`)
                  .join(""),
              }),
          onSpawn,
        });
        yield* restoreAll;
        // The first pass removes a nested workspace it empties, and Git cannot run there.
        yield* recreateWorkspace;
        // restore writes and removes in one pass in index order, so on a case-insensitive volume
        // removing `components/a` deletes the `Components/a` it just wrote. The index now matches
        // the checkpoint, so a second pass only writes back what is missing.
        if (ignoreCase) {
          const missing = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...longPaths, "ls-files", "--deleted", "-z", "--", ...scope],
            maxOutputBytes: 1,
            outputMode: "truncate",
          });
          if (missing.stdoutTruncated) yield* restoreAll;
        }
        if (sparseCheckout) {
          // Sparse exclusions stay excluded; only skip-worktree paths the rules select are manual.
          const manual = yield* Effect.gen(function* () {
            const skipped: string[] = [];
            let recordStart = true;
            let keep = false;
            let record: Uint8Array[] = [];
            yield* vcsProcess.run({
              operation,
              command: "git",
              cwd: input.cwd,
              args: ["ls-files", "--full-name", "--sparse", "-v", "-z", "--", ...scope],
              maxOutputBytes: 4_096,
              outputMode: "truncate",
              // The index can be huge; keep only the "S "/"s " records of the NUL-delimited list.
              onStdoutChunk: (chunk) => {
                let start = 0;
                while (start < chunk.length) {
                  const end = chunk.indexOf(0, start);
                  if (recordStart) {
                    keep = chunk[start] === 83 || chunk[start] === 115;
                    record = [];
                  }
                  if (keep) {
                    record.push(Buffer.from(chunk.subarray(start, end === -1 ? undefined : end)));
                    if (end !== -1) {
                      const entry = Buffer.concat(record).subarray(2);
                      record = [];
                      // Sparse directory entries are exclusions; stdin cannot carry non-UTF-8.
                      if (entry.at(-1) !== 47 && NodeBuffer.isUtf8(entry))
                        skipped.push(entry.toString("utf8"));
                    }
                  }
                  recordStart = end !== -1;
                  if (!recordStart) break;
                  start = end + 1;
                }
              },
            });
            if (skipped.length === 0) return skipped;
            const stdin = skipped.join("\0") + "\0";
            // check-rules echoes a subset of its input, so the input size bounds its output.
            const rules = yield* execute({
              operation,
              cwd: input.cwd,
              args: ["sparse-checkout", "check-rules", "-z"],
              stdin,
              maxOutputBytes: Buffer.byteLength(stdin),
              outputMode: "error",
            });
            return rules.stdout.split("\0").filter((entry) => entry.length > 0);
          }).pipe(
            // A Git without ls-files --sparse or check-rules keeps the plain restore's result.
            Effect.orElseSucceed((): string[] => []),
          );
          if (manual.length > 0) {
            yield* execute({
              operation,
              cwd: input.cwd,
              args: [
                ...restore,
                "--ignore-skip-worktree-bits",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
              ],
              stdin: manual.map((entry) => `:(top,literal)${entry}\0`).join(""),
            });
          }
        }
      }
      const indexCleanPaths = Effect.fnUntraced(function* (
        cwd: string,
        env: NodeJS.ProcessEnv,
        paths: ReadonlyArray<string>,
      ) {
        const listed = yield* execute({
          operation,
          cwd,
          args: [
            ...restoreConfig,
            "-c",
            "core.splitIndex=false",
            "-c",
            "index.sparse=false",
            "update-index",
            "--index-info",
          ],
          env,
          // Only the paths matter: the commit is an object name of the right length.
          stdin: paths.map((quoted) => `100644 ${commitOid}\t${quoted}\n`).join(""),
        });
        // Git can succeed while omitting a path, which would leave it exposed to clean.
        if (/^Ignoring path /m.test(listed.stderr)) {
          const folder = (yield* execute({
            operation,
            cwd,
            args: ["rev-parse", "--show-prefix"],
          })).stdout.replace(/\r?\n$/, "");
          const names = Array.from(listed.stderr.matchAll(/^Ignoring path (.*)$/gm), ([, name]) =>
            path.join(cwd, name!.slice(name!.startsWith(folder) ? folder.length : 0)),
          );
          return yield* new VcsUnsupportedOperationError({
            operation: VcsDriver.RESTORE_REFUSED_OPERATION,
            kind: "git",
            detail: `Files could not be reverted because Git cannot store the name of ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}, so there is no copy of it. Rename or move it, then try again.`,
          });
        }
      });
      // What the latest clean left because no snapshot has it.
      let kept: ReadonlyArray<string> = [];
      const recoverablePaths = yield* Effect.cached(
        Effect.forEach(input.recoverableFrom ?? [], (ref) =>
          resolveCheckpointCommit(input.cwd, ref).pipe(
            Effect.flatMap((commit) =>
              commit === null
                ? Effect.succeed([])
                : listQuoted(["ls-tree", "-r", "--full-tree", "--name-only", commit]),
            ),
          ),
        ).pipe(Effect.map((lists) => new Set(lists.flat().map(pathKey)))),
      );
      const listUntracked = (fullName: boolean) =>
        listQuoted([
          "ls-files",
          "--others",
          "--exclude-standard",
          ...(fullName ? ["--full-name"] : []),
          "--",
          ...scope,
        ]);
      const listVisibleUntracked = listUntracked(true).pipe(
        Effect.map((paths) =>
          paths.filter(
            // Clean skips nested repositories, and Git for Windows takes no device name in an index.
            (quoted) =>
              !/\/"?$/.test(quoted) &&
              !(
                hostPlatform === "win32" &&
                quoted.replace(/^"|"$/g, "").split("/").some(matchesDeviceFilePattern)
              ),
          ),
        ),
      );
      // Clean leaves alone what its index lists, so a copy of the index lists what must stay. That
      // works for any name and any number of files, where -e takes patterns on the command line.
      const cleanEnv = Effect.gen(function* () {
        const env = { LC_ALL: "C" };
        kept = [];
        if (hostPlatform === "win32") yield* removeNewFolderLinks(yield* listUntracked(false));
        if (input.recoverableFrom === undefined) return env;
        const untracked = yield* listVisibleUntracked;
        if (untracked.length === 0) return env;
        const recoverable = yield* recoverablePaths;
        kept = untracked.filter((quoted) => !recoverable.has(pathKey(quoted)));
        if (kept.length === 0) return env;
        const located = yield* locateIndex;
        const copy = yield* Effect.gen(function* () {
          const indexPath = path.resolve(yield* fileSystem.realPath(input.cwd), located);
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            directory: path.dirname(indexPath),
            prefix: INDEX_COPY_PREFIX,
          });
          const target = path.join(directory, "index");
          if (yield* fileSystem.exists(indexPath)) {
            yield* fileSystem.copyFile(indexPath, target).pipe(retryIndexPublish);
          }
          return target;
        }).pipe(
          Effect.mapError(
            (cause) =>
              new VcsProcessExitError({
                operation,
                command: "git clean",
                cwd: input.cwd,
                exitCode: 0,
                detail: `Could not protect untracked files: ${cause.message}`,
              }),
          ),
        );
        yield* indexCleanPaths(input.cwd, { ...env, GIT_INDEX_FILE: copy }, kept);
        return { ...env, GIT_INDEX_FILE: copy };
      });
      if (keepUntracked) {
        kept = yield* listVisibleUntracked;
        if (kept.length > 0) input.onUntrackedKept?.(kept.length);
      } else {
        let env = yield* cleanEnv;
        // git clean can unlink files even when another command holds the real index lock.
        const clean = (env: NodeJS.ProcessEnv) =>
          Effect.acquireUseRelease(
            acquireGitIndexLock(fileSystem, indexLock).pipe(
              Effect.mapError((cause) =>
                refuseRestoreIndex(
                  input.cwd,
                  cause.reason._tag === "AlreadyExists"
                    ? VcsProcess.GIT_INDEX_LOCKED_DETAIL
                    : `Could not lock the Git index: ${cause.message}`,
                ),
              ),
            ),
            () =>
              execute({
                operation,
                cwd: input.cwd,
                args: [...longPaths, "clean", "-fd", ...keepDeviceFiles, "--", ...scope],
                env,
                allowNonZeroExit: true,
                onSpawn,
              }),
            () => releaseIndexLock(indexLock),
          );
        // Windows lets clean remove the emptied workspace itself, and reports that on every pass
        // because the folder is recreated. It is not a leftover.
        const removed = /^Removing (?!\.\/$)/m;
        let cleaned = yield* clean(env);
        // Removing a new .gitignore exposes the files it hid; clean again until nothing is left.
        for (
          let pass = 1;
          pass < 4 && cleaned.exitCode === 0 && removed.test(cleaned.stdout);
          pass++
        ) {
          yield* recreateWorkspace;
          env = yield* cleanEnv;
          cleaned = yield* clean(env);
        }
        if (cleaned.exitCode === 0 && removed.test(cleaned.stdout)) {
          yield* recreateWorkspace;
          const remaining = yield* execute({
            operation,
            cwd: input.cwd,
            args: [...longPaths, "clean", "-dn", ...keepDeviceFiles, "--", ...scope],
            env: yield* cleanEnv,
          });
          if (/^Would remove (?!\.\/$)/m.test(remaining.stdout)) {
            yield* resetIndex;
            return yield* new VcsProcessExitError({
              operation,
              command: "git clean",
              cwd: input.cwd,
              exitCode: 0,
              detail: "Could not clean the checkpoint workspace: untracked files remain.",
            });
          }
        }
        if (cleaned.exitCode !== 0) {
          // Git can remove every child, then fail trying to remove './' itself.
          const emptiedWorkspace =
            cleaned.exitCode === 1 &&
            /^warning: failed to remove \.\/: [^\n]+$/.test(cleaned.stderr.trim()) &&
            (yield* fileSystem.readDirectory(input.cwd).pipe(
              Effect.map((entries) => entries.length === 0),
              Effect.orElseSucceed(() => false),
            ));
          if (!emptiedWorkspace) {
            yield* resetIndex;
            return yield* new VcsProcessExitError({
              operation,
              command: "git clean",
              cwd: input.cwd,
              exitCode: cleaned.exitCode,
              detail: cleaned.stderr.trim() || "Could not clean the checkpoint workspace.",
            });
          }
        }
      }
      // Shown again, files like node_modules or .env would fill the next checkpoint, and the rewind
      // after that would delete them. After clean, so it still ran under the checkpoint's rules.
      const exposed =
        ignoreRules === null
          ? []
          : kept.filter((quoted) => !ignoreRules.visible.has(pathKey(quoted)));
      if (ignoreRules !== null && exposed.length > 0) {
        const unquoted = (quoted: string) => pathKey(quoted.replace(/^"/, ""));
        const folders = new Set(
          exposed.flatMap((quoted) => {
            const parts = unquoted(quoted).split("/");
            return parts.map((_, depth) => parts.slice(0, depth).join("/"));
          }),
        );
        const left = ignoreRules.changed.filter((quoted) =>
          folders.has(unquoted(quoted).replace(/(?:^|\/)\.gitignore"?$/, "")),
        );
        if (left.length > 0) {
          yield* Effect.logWarning("A rewind left .gitignore files that hide files it kept", {
            cwd: input.cwd,
            count: left.length,
            paths: left.slice(0, 20),
          });
          // One the folder no longer had is removed again: restore does not overlay.
          yield* execute({
            operation,
            cwd: input.cwd,
            args: [
              ...restoreConfig,
              "restore",
              "--source",
              ignoreRules.now,
              "--worktree",
              "--pathspec-from-file=-",
            ],
            stdin: left
              .map((quoted) => `${quoted.replace(/^"?/, (quote) => `${quote}:(top,literal)`)}\n`)
              .join(""),
            onSpawn,
          });
        }
      }
      yield* resetIndex;
      yield* keepIndex;
      if (!(yield* hasGitlinks(input.cwd))) return true;

      // A submodule without this ref was not captured, and restoring it to HEAD would lose edits.
      // The root is already restored, so a failing submodule must not hide that from the caller.
      yield* listNestedCheckouts(input.cwd).pipe(
        Effect.flatMap((submodules) =>
          Effect.forEach(
            submodules,
            (cwd) =>
              Effect.gen(function* () {
                if (!isRestoreSubmodule(input, cwd)) return;
                const { recoverableFrom, keepIgnoreRulesOf, onSubmoduleLeft, onUntrackedKept } =
                  input;
                if ((yield* resolveCheckpointCommit(cwd, input.checkpointRef)) === null) {
                  if (onSubmoduleLeft === undefined) return;
                  const recorded = yield* execute({
                    operation,
                    cwd: input.cwd,
                    args: [
                      "rev-parse",
                      "--verify",
                      "--quiet",
                      `${commitOid}:./${path.relative(input.cwd, cwd).replaceAll(path.sep, "/")}`,
                    ],
                    allowNonZeroExit: true,
                  });
                  const head = yield* checkpoints.resolveCleanHead(cwd);
                  if (head === null || head !== recorded.stdout.trim())
                    onSubmoduleLeft({ cwd, intact: true });
                  return;
                }
                const child = input.preflight?.submodules?.get(cwd);
                if (input.preflight !== undefined && child === undefined) {
                  onSubmoduleLeft?.({ cwd, intact: true });
                  return;
                }
                if (recoverableFrom !== undefined) {
                  const found = yield* Effect.forEach(recoverableFrom, (ref) =>
                    resolveCheckpointCommit(cwd, ref),
                  );
                  if (found.every((commit) => commit === null)) {
                    onSubmoduleLeft?.({ cwd, intact: true });
                    return yield* Effect.logWarning("submodule left as it is, without a snapshot", {
                      cwd,
                    });
                  }
                }
                const nestedLeft: Array<VcsDriver.VcsSubmoduleLeft> = [];
                let preparationRefused = false;
                yield* checkpoints
                  .restoreCheckpoint({
                    cwd,
                    checkpointRef: input.checkpointRef,
                    fallbackToHead: false,
                    ...(child === undefined ? {} : { preflight: child }),
                    onPreparationRefused: () => {
                      preparationRefused = true;
                    },
                    ...(recoverableFrom === undefined ? {} : { recoverableFrom }),
                    ...(keepIgnoreRulesOf === undefined ? {} : { keepIgnoreRulesOf }),
                    ...(onUntrackedKept === undefined ? {} : { onUntrackedKept }),
                    ...(onSubmoduleLeft === undefined
                      ? {}
                      : { onSubmoduleLeft: (left) => void nestedLeft.push(left) }),
                  })
                  .pipe(
                    // Half restored, it would hold neither the old files nor the new ones.
                    Effect.tapError(() => {
                      if (onSubmoduleLeft === undefined) return Effect.void;
                      if (preparationRefused)
                        return Effect.sync(() => onSubmoduleLeft({ cwd, intact: true }));
                      const before = keepIgnoreRulesOf;
                      // Already putting a failed restore back, there is nothing else to go to.
                      if (before === undefined)
                        return Effect.sync(() => onSubmoduleLeft({ cwd, intact: false }));
                      return checkpoints
                        .restoreCheckpoint({
                          cwd,
                          checkpointRef: before,
                          fallbackToHead: false,
                          recoverableFrom: [input.checkpointRef],
                        })
                        .pipe(
                          Effect.orElseSucceed(() => false),
                          Effect.map((intact) => onSubmoduleLeft({ cwd, intact })),
                        );
                    }),
                  );
                nestedLeft.forEach((left) => onSubmoduleLeft?.(left));
              }).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("submodule checkpoint restore failed", { cwd, cause }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catch((cause) => {
          if (input.keepIgnoreRulesOf === undefined)
            input.onSubmoduleLeft?.({ cwd: input.cwd, intact: false });
          return Effect.logWarning("submodule checkpoint restore failed", {
            cwd: input.cwd,
            cause,
          });
        }),
      );

      return true;
    }, Effect.scoped),

    snapshotIndex: Effect.fn("GitVcsDriver.checkpoints.snapshotIndex")(function* (input) {
      const { cwd } = input;
      const operation = "GitVcsDriver.checkpoints.snapshotIndex";
      const excludePaths = (input.excludePaths ?? []).map((entry) => entry.replace(/\/+$/, ""));
      const isExcluded = (checkout: string) =>
        excludePaths.some((entry) => isWithinRoot(path, checkout, path.resolve(cwd, entry)));
      const failed = (detail: string) => (cause: PlatformError.PlatformError) =>
        new VcsProcessExitError({
          operation,
          command: "git",
          cwd,
          exitCode: 0,
          detail: `${detail}: ${cause.message}`,
        });
      // Copies a server that stopped mid-rewind left behind. Only a folder with our name, a day old
      // and holding nothing but an index can be told from one still in use or from someone's files.
      const removeStoppedCopies = Effect.fnUntraced(
        function* (gitDirectory: string) {
          const now = yield* Clock.currentTimeMillis;
          for (const name of yield* fileSystem.readDirectory(gitDirectory)) {
            if (!STOPPED_INDEX_COPY.test(name)) continue;
            const directory = path.join(gitDirectory, name);
            const { type, mtime } = yield* fileSystem.lstat(directory);
            const age =
              now - Option.match(mtime, { onNone: () => now, onSome: (at) => at.getTime() });
            if (type !== "Directory" || age < STOPPED_INDEX_COPY_MIN_AGE_MS) continue;
            const files = yield* fileSystem.readDirectoryEntries(directory);
            const ours = files.every(
              (file) =>
                file.type === "File" && (file.name === "index" || file.name === "index.lock"),
            );
            if (ours) yield* fileSystem.remove(directory, { recursive: true });
          }
        },
        Effect.ignore({ log: true }),
      );
      // A scope can be one of several folders of its repository, whose index they share. Carries
      // what is staged outside it now over to the copy, so publishing that undoes nobody's work.
      const keepOtherFolders = Effect.fnUntraced(function* (
        /** The repository's root: the scope's own folder may be gone by now. */
        root: string,
        scope: ReadonlyArray<string>,
        backup: string,
      ) {
        const outside = Effect.fnUntraced(function* (env: NodeJS.ProcessEnv) {
          const list = (pathspecs: ReadonlyArray<string>) =>
            execute({
              operation,
              cwd: root,
              args: [
                "-c",
                "core.quotePath=true",
                "ls-files",
                "--full-name",
                "--stage",
                "-v",
                "--",
                ...pathspecs,
              ],
              env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
              maxOutputBytes: Number.POSITIVE_INFINITY,
            }).pipe(
              Effect.map((listed) => listed.stdout.split("\n").filter((line) => line !== "")),
            );
          const inside = new Set(yield* list(scope));
          const entries = new Map<string, string[]>();
          for (const line of yield* list(["."])) {
            if (inside.has(line)) continue;
            const quoted = line.slice(line.indexOf("\t") + 1);
            entries.set(quoted, [...(entries.get(quoted) ?? []), line]);
          }
          return entries;
        });
        const saved = yield* outside({ GIT_INDEX_FILE: backup });
        const current = yield* outside({});
        const removed: string[] = [];
        const added: string[] = [];
        const flagged = { "--assume-unchanged": [] as string[], "--skip-worktree": [] as string[] };
        for (const quoted of new Set([...saved.keys(), ...current.keys()])) {
          const before = saved.get(quoted) ?? [];
          const after = current.get(quoted) ?? [];
          if (before.join("\n") === after.join("\n")) continue;
          // Quoted paths round-trip, including non-UTF-8 names; mode 0 removes every stage.
          if (before[0] !== undefined) removed.push(`0 ${before[0].split(" ")[2]}\t${quoted}\n`);
          for (const line of after) {
            const tag = line.slice(0, 1);
            added.push(`${line.slice(2)}\n`);
            if (tag !== tag.toUpperCase()) flagged["--assume-unchanged"].push(`${quoted}\n`);
            if (tag.toUpperCase() === "S") flagged["--skip-worktree"].push(`${quoted}\n`);
          }
        }
        const updateCopy = (args: ReadonlyArray<string>, stdin: string) =>
          execute({
            operation,
            cwd: root,
            args: [...restoreConfig, "-c", "core.splitIndex=false", "update-index", ...args],
            env: { GIT_INDEX_FILE: backup },
            stdin,
          });
        if (removed.length + added.length > 0) {
          yield* updateCopy(["--index-info"], [...removed, ...added].join(""));
        }
        for (const [flag, paths] of Object.entries(flagged)) {
          if (paths.length === 0) continue;
          yield* updateCopy([flag, "--stdin"], paths.join(""));
        }
      });
      const snapshot = Effect.fnUntraced(function* (folder: string) {
        const located = yield* execute({
          operation,
          cwd: folder,
          args: ["rev-parse", "--git-path", "index"],
        });
        const saved = yield* Effect.gen(function* () {
          const indexLink = path.resolve(
            yield* fileSystem.realPath(folder),
            located.stdout.replace(/\r?\n$/, ""),
          );
          if (!(yield* fileSystem.exists(indexLink))) return null;
          const indexPath = yield* fileSystem.realPath(indexLink);
          yield* removeStoppedCopies(path.dirname(indexPath));
          // Beside the index, so putting it back is one rename.
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            directory: path.dirname(indexPath),
            prefix: INDEX_COPY_PREFIX,
          });
          const backup = path.join(directory, "index");
          const { mtime } = yield* fileSystem.stat(indexPath);
          yield* fileSystem.copyFile(indexPath, backup).pipe(retryIndexPublish);
          return { indexPath, backup, mtime };
        }).pipe(Effect.mapError(failed("Could not save the Git index")));
        if (saved === null) return Effect.void;
        const { indexPath, backup, mtime } = saved;
        const locate = (flag: "--show-prefix" | "--show-cdup") =>
          execute({ operation, cwd: folder, args: ["rev-parse", flag] }).pipe(
            Effect.map((result) => result.stdout.replace(/\r?\n$/, "")),
          );
        // Submodules are whole repositories; only the folder itself can be part of one.
        const prefix = folder === cwd ? yield* locate("--show-prefix") : "";
        const shared =
          prefix === "" && (folder !== cwd || excludePaths.length === 0)
            ? null
            : {
                root: path.resolve(
                  yield* fileSystem
                    .realPath(folder)
                    .pipe(Effect.mapError(failed("Could not save the Git index"))),
                  yield* locate("--show-cdup"),
                ),
                scope: [
                  prefix === "" ? "." : `:(literal)${prefix}`,
                  ...excludedPathspecs(excludePaths.map((entry) => `${prefix}${entry}`)),
                ],
              };
        // A split index only points at its sharedindex base, which a restore may expire.
        const unreadable = yield* execute({
          operation,
          cwd: folder,
          args: [
            ...restoreConfig,
            "-c",
            "core.splitIndex=false",
            "update-index",
            "--no-split-index",
          ],
          env: { GIT_INDEX_FILE: backup },
        }).pipe(
          Effect.as(null),
          Effect.catchIf(Schema.is(VcsProcessExitError), (error) =>
            // A restore needs the root's index, so only a submodule can go on without one.
            folder === cwd
              ? Effect.fail(error)
              : execute({
                  operation,
                  cwd: folder,
                  args: ["ls-files", "--cached", "-z", "--", ":(exclude,top)*"],
                  env: { GIT_OPTIONAL_LOCKS: "0" },
                  allowNonZeroExit: true,
                  maxOutputBytes: 1,
                  outputMode: "truncate",
                }).pipe(
                  Effect.flatMap((probe) =>
                    probe.exitCode === 0 ? Effect.fail(error) : Effect.succeed(error),
                  ),
                ),
          ),
        );
        if (unreadable !== null) {
          yield* Effect.logWarning("Rewinding without a copy of a submodule's unreadable index", {
            cwd: folder,
            cause: unreadable,
          });
          return null;
        }
        // Git's racy-clean check distrusts entries as new as the index, so keep its time.
        const seconds = Option.match(mtime, {
          onNone: () => 0,
          onSome: (date) => Math.max(0, Math.floor(date.getTime() / 1000)),
        });
        yield* fileSystem
          .utimes(backup, seconds, seconds)
          .pipe(Effect.mapError(failed("Could not save the Git index")));
        const notPutBack = failed("Could not put the Git index back");
        return Effect.acquireUseRelease(
          acquireGitIndexLock(fileSystem, `${indexPath}.lock`).pipe(Effect.mapError(notPutBack)),
          () =>
            (shared === null
              ? Effect.void
              : keepOtherFolders(shared.root, shared.scope, backup)
            ).pipe(
              Effect.andThen(
                fileSystem
                  .rename(backup, indexPath)
                  .pipe(retryIndexPublish, Effect.uninterruptible, Effect.mapError(notPutBack)),
              ),
            ),
          () => releaseIndexLock(`${indexPath}.lock`),
        );
      });
      const restores: Array<Effect.Effect<void, VcsError>> = [];
      const pending = [cwd];
      for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
        const restore = yield* snapshot(folder);
        if (restore === null) continue;
        restores.push(restore);
        // A folder left to another scope's restore has its own copy there.
        pending.push(
          ...(yield* listNestedCheckouts(folder)).filter((checkout) => !isExcluded(checkout)),
        );
      }
      return Effect.gen(function* () {
        const failures = (yield* Effect.forEach(restores, Effect.result)).filter(Result.isFailure);
        if (failures[0] !== undefined) return yield* failures[0].failure;
      });
    }),

    diffCheckpoints: Effect.fn("GitVcsDriver.checkpoints.diffCheckpoints")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      if (input.filePaths?.length === 0) return "";
      yield* Effect.annotateCurrentSpan({
        "checkpoint.cwd": input.cwd,
        "checkpoint.from_ref": input.fromCheckpointRef,
        "checkpoint.to_ref": input.toCheckpointRef,
        "checkpoint.ignore_whitespace": input.ignoreWhitespace,
        "checkpoint.format": input.format ?? "patch",
        "checkpoint.fallback_from_to_head": input.fallbackFromToHead,
      });

      const diffExclusions = excludedPathspecs(input.excludePaths);
      let fromRevision = input.range?.from ?? (yield* resolveTurnStart(input));
      if (input.fallbackFromToHead === true && input.range === undefined) {
        const resolvedFromCommit = yield* resolveCheckpointCommit(
          input.cwd,
          input.fromCheckpointRef,
        );
        if (!resolvedFromCommit) {
          const headCommit = yield* resolveHeadCommit(input.cwd);
          if (!headCommit) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git diff",
              cwd: input.cwd,
              exitCode: 1,
              detail: "Checkpoint ref is unavailable for diff operation.",
            });
          }
          fromRevision = headCommit;
        }
      }

      const result = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          // Not --no-relative, which Git before 2.28 rejects.
          "-c",
          "diff.relative=false",
          "-c",
          "diff.suppressBlankEmpty=false",
          "diff",
          ...(input.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=none",
          "--submodule=short",
          ...PATCH_RENDER_PREFIX_ARGS,
          ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
          `${fromRevision}^{commit}`,
          `${input.range?.to ?? input.toCheckpointRef}^{commit}`,
          // Paths are repository-relative, while cwd can be a subdirectory.
          ...(input.filePaths
            ? ["--", ...input.filePaths.map((file) => `:(top,literal)${file}`), ...diffExclusions]
            : diffExclusions.length > 0
              ? ["--", ":(top)", ...diffExclusions]
              : []),
        ],
        allowNonZeroExit: true,
        maxOutputBytes: input.maxOutputBytes ?? VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: input.format === "numstat" ? "error" : "truncate",
      });

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation,
          command: "git diff",
          cwd: input.cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "Checkpoint ref is unavailable for diff operation.",
        });
      }

      return result.stdout;
    }),

    listAuthoredPaths: Effect.fn("GitVcsDriver.checkpoints.listAuthoredPaths")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.listAuthoredPaths";
      const { turnStart, to, capturedAt, startHead, endHead } =
        input.range === undefined
          ? yield* Effect.gen(function* () {
              const turnStart = yield* resolveTurnStart(input);
              const heads = yield* execute({
                operation,
                cwd: input.cwd,
                args: [
                  "log",
                  "--no-walk=unsorted",
                  "--format=%ct %P",
                  `${turnStart}^{commit}`,
                  `${input.toCheckpointRef}^{commit}`,
                ],
              });
              const [fromLine = "", toLine = ""] = heads.stdout.trimEnd().split("\n");
              const [capturedAt = "", startHead = ""] = fromLine.split(" ");
              const [, endHead = ""] = toLine.split(" ");
              return { turnStart, to: input.toCheckpointRef, capturedAt, startHead, endHead };
            })
          : {
              turnStart: input.range.from,
              to: input.range.to,
              capturedAt: input.range.fromCapturedAt,
              startHead: input.range.startHead,
              endHead: input.range.endHead,
            };
      if (startHead === "" || endHead === "" || startHead === endHead) {
        return null;
      }

      const listLines = (args: ReadonlyArray<string>, stdin?: string, timeoutMs?: number) =>
        execute({
          operation,
          cwd: input.cwd,
          // log.showSignature prints verification text into the output.
          args: ["-c", "log.showSignature=false", ...args],
          ...(stdin === undefined ? {} : { stdin }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\n").filter((line) => line !== "")));
      const listPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        execute({
          operation,
          cwd: input.cwd,
          args: [
            "-c",
            "diff.relative=false",
            // log.showSignature prints verification text into the path list.
            "-c",
            "log.showSignature=false",
            ...args,
            "--name-only",
            "-z",
            "--no-renames",
            "--ignore-submodules=none",
            "--no-ext-diff",
          ],
          ...(stdin === undefined ? {} : { stdin }),
          maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\0")));

      // Refs under `namespace` that contain any of `commits`. Only the oldest commits of the set
      // are passed on, since a ref containing a descendant also contains its ancestors.
      const listRefsContaining = Effect.fn("GitVcsDriver.checkpoints.listRefsContaining")(
        function* (commits: ReadonlySet<string>, namespace: "refs/remotes" | "refs/heads") {
          const roots = (yield* listLines(
            ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"],
            `${[...commits].join("\n")}\n`,
          )).flatMap((line) => {
            const [commit = "", ...parents] = line.split(" ");
            return parents.some((parent) => commits.has(parent)) ? [] : [commit];
          });
          const outputs = yield* Effect.forEach(Arr.chunksOf(roots, 256), (chunk) =>
            execute({
              operation,
              cwd: input.cwd,
              args: [
                "for-each-ref",
                "--format=%(refname)",
                ...chunk.flatMap((commit) => ["--contains", commit]),
                namespace,
              ],
              maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
              outputMode: "error",
            }),
          );
          // A ref name that is not UTF-8 would not survive the round trip, so Git lists them.
          if (outputs.some((output) => output.stdoutInvalidUtf8)) {
            return {
              revisionArgs: [namespace === "refs/heads" ? "--branches" : "--remotes"],
              refs: [],
            };
          }
          const refs = outputs.flatMap((output) => output.stdout.split("\n"));
          return { revisionArgs: [], refs: [...new Set(refs.filter((ref) => ref !== ""))] };
        },
      );
      // With --walk-reflogs, --max-age compares each entry's own time; --since would guess at a
      // date and reads a timestamp before 1973 as now. Walking many reflogs at once slows down
      // quadratically with the refs passed: --all took 40 s in a repository with 29k refs.
      const walkReflogs = Effect.fn("GitVcsDriver.checkpoints.walkReflogs")(function* (
        revisionArgs: ReadonlyArray<string>,
        refs: ReadonlyArray<string>,
      ) {
        const lines = yield* listLines(
          [
            "log",
            "--walk-reflogs",
            ...revisionArgs,
            `--max-age=${capturedAt}`,
            "--format=%H %gD %gs",
            // A listed ref may be pruned before this walk reads it.
            "--ignore-missing",
            "--stdin",
          ],
          `${refs.join("\n")}\n`,
        );
        return lines.map(parseCheckpointReflogEntry);
      });

      // A commit is an import when a fetch delivered it since the previous checkpoint and no
      // reflog shows this repository creating it. Only refs containing a turn commit are read;
      // a remote-tracking ref force-moved off one after the fetch is missed, which keeps that
      // commit attributed to the turn.
      const listImportedCommits = Effect.fn("GitVcsDriver.checkpoints.listImportedCommits")(
        function* (candidates: ReadonlySet<string>) {
          const remote = yield* listRefsContaining(candidates, "refs/remotes");
          if (remote.revisionArgs.length === 0 && remote.refs.length === 0) {
            return new Set<string>();
          }
          // A push records commits this repository already had.
          const fetchedTips = new Set(
            (yield* walkReflogs(remote.revisionArgs, remote.refs))
              .filter((entry) => entry.fetched && entry.subject !== "update by push")
              .map((entry) => entry.commit),
          );
          if (fetchedTips.size === 0) return fetchedTips;
          const fetched = new Set(
            (yield* listLines(
              ["rev-list", `--max-age=${capturedAt}`, "--stdin"],
              `${[...fetchedTips, `^${startHead}`].join("\n")}\n`,
            )).filter((commit) => candidates.has(commit)),
          );
          if (fetched.size === 0) return fetched;
          // Fetching another branch can deliver a commit that was made here and pushed. Every
          // worktree's HEAD reflog is read, since a detached HEAD may have moved off the commit
          // it made; --all with refs/* excluded yields exactly those HEADs.
          const local = yield* listRefsContaining(fetched, "refs/heads");
          const createdHere = new Set(
            (yield* walkReflogs(["--exclude=refs/*", "--all", ...local.revisionArgs], local.refs))
              .filter(isLocalReflogCreation)
              .map((entry) => entry.commit),
          );
          return new Set([...fetched].filter((commit) => !createdHere.has(commit)));
        },
      );

      // Remerge diffs retain merge conflict fixes while excluding clean upstream changes.
      // Older Git gets dense combined diffs, which miss a conflict resolved to one side's
      // version, so it also keeps every path more than one parent changed since the merge base.
      const remerge = yield* supportsRemergeDiff(input.cwd);
      const listMergeSharedPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        listLines(["rev-list", "--merges", "--parents", ...args], stdin).pipe(
          Effect.flatMap((merges) =>
            Effect.forEach(
              merges,
              Effect.fnUntraced(function* (merge) {
                const parents = merge.split(" ").slice(1);
                const [base] = yield* listLines(["merge-base", "--octopus", ...parents]).pipe(
                  // Unrelated histories have no merge base; the combined diff still applies.
                  Effect.orElseSucceed((): ReadonlyArray<string> => []),
                );
                if (base === undefined) return [];
                const changed = yield* Effect.forEach(
                  parents,
                  (parent) => listPaths(["diff", base, parent]),
                  { concurrency: "unbounded" },
                );
                const counts = new Map<string, number>();
                for (const path of changed.flatMap((paths) => [...new Set(paths)])) {
                  if (path === "") continue;
                  counts.set(path, (counts.get(path) ?? 0) + 1);
                }
                return [...counts].flatMap(([path, count]) => (count > 1 ? [path] : []));
              }),
              { concurrency: 4 },
            ),
          ),
          Effect.map((lists) => lists.flat()),
        );
      const listCommitPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        remerge
          ? listPaths(["log", ...args, "--format=", "--diff-merges=remerge"], stdin)
          : Effect.all(
              [
                listPaths(["log", ...args, "--format=", "--cc"], stdin),
                listMergeSharedPaths(args, stdin),
              ],
              { concurrency: "unbounded" },
            ).pipe(Effect.map((lists) => lists.flat()));
      const [recentCommits, ...pathLists] = yield* Effect.all(
        [
          listLines(["rev-list", `--max-age=${capturedAt}`, `${startHead}..${endHead}`]),
          listPaths(["diff", startHead, `${turnStart}^{commit}`]),
          listPaths(["diff", endHead, `${to}^{commit}`]),
          listCommitPaths([`${endHead}..${startHead}`]),
        ],
        { concurrency: "unbounded" },
      );
      // Local creation evidence already overrides fetched history in the full scan.
      const unprovenCommits = new Set(recentCommits);
      if (recentCommits.length > 0 && recentCommits.length <= HEAD_MOVES_SCAN_LIMIT) {
        yield* listLines(
          [
            "log",
            "--walk-reflogs",
            `--max-count=${HEAD_MOVES_SCAN_LIMIT}`,
            "HEAD",
            `--since=@${capturedAt}`,
            "--format=%H %gD %gs",
          ],
          undefined,
          1_000,
        ).pipe(
          Effect.map((lines) => {
            for (const line of lines) {
              const entry = parseCheckpointReflogEntry(line);
              if (isLocalReflogCreation(entry)) unprovenCommits.delete(entry.commit);
            }
          }),
          Effect.catch((error) =>
            Effect.logDebug("local authorship probe failed; using full reflogs", {
              operation,
              errorTag: error._tag,
            }),
          ),
        );
      }
      // Without readable reflogs every recent commit stays attributed, as before.
      const importedCommits =
        unprovenCommits.size === 0
          ? new Set<string>()
          : yield* listImportedCommits(unprovenCommits).pipe(
              Effect.orElseSucceed(() => new Set<string>()),
            );
      const ownCommits = recentCommits.filter((commit) => !importedCommits.has(commit));
      const ownCommitPaths =
        ownCommits.length === 0
          ? []
          : yield* listCommitPaths(["--no-walk=unsorted", "--stdin"], `${ownCommits.join("\n")}\n`);
      return new Set([...pathLists.flat(), ...ownCommitPaths].filter((path) => path.length > 0));
    }),

    deleteCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.deleteCheckpointRefs")(
      function* (input) {
        yield* Effect.forEach(
          input.checkpointRefs,
          (checkpointRef) =>
            execute({
              operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
              cwd: input.cwd,
              args: [...updateRef, "-d", checkpointRef],
            }).pipe(
              // Another Git command can hold a ref lock for a moment.
              Effect.retry({
                while: (error) => error._tag === "VcsProcessExitError" && error.retryable === true,
                times: 3,
                schedule: Schedule.exponential("50 millis"),
              }),
              Effect.catchTags({
                VcsProcessExitError: (error) =>
                  Effect.logWarning("Could not delete a checkpoint ref", {
                    cwd: input.cwd,
                    checkpointRef,
                    detail: error.detail,
                  }),
              }),
            ),
          { discard: true },
        );
        if (!(yield* hasGitlinks(input.cwd))) return;
        const submodules = yield* listSubmodules(input.cwd).pipe(Effect.orElseSucceed(() => []));
        for (const cwd of submodules) {
          yield* checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: input.checkpointRefs });
        }
      },
    ),

    clearCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.clearCheckpointRefs")(
      function* (input) {
        if (input.prefixes.length === 0) return;
        const listed = yield* execute({
          operation: "GitVcsDriver.checkpoints.clearCheckpointRefs.list",
          cwd: input.cwd,
          args: ["for-each-ref", "--format=%(refname)", ...input.prefixes],
          maxOutputBytes: 16 * 1024 * 1024,
          outputMode: "error",
        });
        const refs = listed.stdout.split("\n").filter((ref) => ref !== "");
        if (refs.length > 0) {
          yield* execute({
            operation: "GitVcsDriver.checkpoints.clearCheckpointRefs.delete",
            cwd: input.cwd,
            // Remove a symbolic checkpoint itself, never its branch/tag target.
            args: [...updateRef, "--no-deref", "-z", "--stdin"],
            stdin: refs.map((ref) => `delete ${ref}\0\0`).join(""),
            ...(hostPlatform === "win32" ? { timeoutMs: 300_000 } : {}),
          });
        }
        if (!(yield* hasGitlinks(input.cwd))) return;
        for (const cwd of yield* listNestedCheckouts(input.cwd)) {
          yield* checkpoints.clearCheckpointRefs({ cwd, prefixes: input.prefixes });
        }
      },
    ),
  };

  return {
    execute,
    checkpoints,
    detectRepository,
    isInsideWorkTree,
    listWorkspaceFiles,
    listRemotes,
    filterIgnoredPaths,
    initRepository,
  };
});

export const makeVcsDriver = Effect.gen(function* () {
  const driver = yield* makeVcsDriverShape();
  return VcsDriver.VcsDriver.of(driver);
});

export const make = Effect.gen(function* () {
  const git = yield* makeGitVcsDriverCore();
  return GitVcsDriver.of(git);
});

export const layerVcs = Layer.effect(VcsDriver.VcsDriver, makeVcsDriver);
export const layer = Layer.effect(GitVcsDriver, make).pipe(Layer.provide(CheckoutCloner.layer));
