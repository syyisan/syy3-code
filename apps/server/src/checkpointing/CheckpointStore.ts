import { type CheckpointRef } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { CheckpointStoreError } from "./Errors.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type {
  VcsCaptureCheckpointInput,
  VcsRestorePreflight,
  VcsSubmoduleLeft,
  VcsCheckpointOps,
  VcsCheckpointRange,
} from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";

export type CaptureCheckpointInput = VcsCaptureCheckpointInput;

export type CheckpointRange = VcsCheckpointRange;

export interface CaptureHeadCheckpointInput {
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

export interface RestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** Checkpoints that can bring back what the restore removes. Untracked files none has stay. */
  readonly recoverableFrom?: ReadonlyArray<CheckpointRef>;
  /** The folder as it is now: its `.gitignore`s keep hiding the files that stay, staging too. */
  readonly keepIgnoreRulesOf?: CheckpointRef;
  readonly onSubmoduleLeft?: (left: VcsSubmoduleLeft) => void;
  readonly onUntrackedKept?: (count: number) => void;
  readonly preflight?: VcsRestorePreflight;
  readonly onPreparationRefused?: () => void;
}

export interface DiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** Limits the diff to these exact paths. An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface ListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface DeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export class CheckpointStore extends Context.Service<
  CheckpointStore,
  {
    readonly isGitRepository: (cwd: string) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly prepareProjectCheckpoint: (
      cwd: string,
    ) => Effect.Effect<void, never, ProjectStore.ProjectStoreV2>;

    /** The range from `previousCheckpointRef`, or null when there is none to compare with. */
    readonly captureCheckpoint: (
      input: CaptureCheckpointInput,
    ) => Effect.Effect<VcsCheckpointRange | null, CheckpointStoreError>;

    /**
     * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
     * Null otherwise. One status, where a capture stages the whole worktree.
     */
    readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, CheckpointStoreError>;

    /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
    readonly captureHeadCheckpoint: (
      input: CaptureHeadCheckpointInput,
    ) => Effect.Effect<void, CheckpointStoreError>;

    readonly hasCheckpointRef: (
      input: Omit<RestoreCheckpointInput, "fallbackToHead">,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly checkpointCommittedAt: VcsCheckpointOps["checkpointCommittedAt"];

    readonly readExternalIgnoreFingerprint: (cwd: string) => Effect.Effect<string | null>;
    readonly prepareRestore: NonNullable<VcsCheckpointOps["prepareRestore"]>;

    readonly checkRestoreIndex: NonNullable<VcsCheckpointOps["checkRestoreIndex"]>;

    readonly copyCheckpointRef: VcsCheckpointOps["copyCheckpointRef"];

    readonly restoreCheckpoint: (
      input: RestoreCheckpointInput,
    ) => Effect.Effect<boolean, CheckpointStoreError>;

    readonly listCheckpointPaths: VcsCheckpointOps["listCheckpointPaths"];

    readonly snapshotIndex: VcsCheckpointOps["snapshotIndex"];

    readonly diffCheckpoints: (
      input: DiffCheckpointsInput,
    ) => Effect.Effect<string, CheckpointStoreError>;

    /** Null means HEAD is unchanged or unrecorded; all changed paths then belong to the turn. */
    readonly listAuthoredPaths: (
      input: ListAuthoredPathsInput,
    ) => Effect.Effect<ReadonlySet<string> | null, CheckpointStoreError>;

    readonly deleteCheckpointRefs: (
      input: DeleteCheckpointRefsInput,
    ) => Effect.Effect<void, CheckpointStoreError>;

    readonly clearCheckpointRefs: VcsCheckpointOps["clearCheckpointRefs"];
  }
>()("t3/checkpointing/CheckpointStore") {}

/** @public */
export const make = Effect.gen(function* () {
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const preparationPermit = yield* Semaphore.make(1);

  const prepareProjectCheckpoint = Effect.fn("CheckpointStore.prepareProjectCheckpoint")(
    function* (cwd: string) {
      // Hydrating a project can discover folders and persist changes for an unsent draft.
      const projects = yield* ProjectStore.ProjectStoreV2;
      const project = yield* projects.findActiveByWorkspaceRoot(cwd);
      if (Option.isNone(project)) return;
      const root = project.value.workspaceRoot;
      const handle = yield* vcsRegistry.detect({ cwd: root });
      yield* handle?.driver.checkpoints.prepareCheckpoint?.(root) ?? Effect.void;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(VcsProcess.CheckpointPreparation, true),
        Effect.timeout("3 seconds"),
        preparationPermit.withPermitsIfAvailable(1),
        Effect.ignore,
      ),
  );

  const resolveCheckpoints = Effect.fn("CheckpointStore.resolveCheckpoints")(function* (
    cwd: string,
  ) {
    const handle = yield* vcsRegistry.resolve({ cwd });
    return handle.driver.checkpoints satisfies VcsCheckpointOps;
  });

  // The registry reads an unreadable repository as none; ask Git again so that fails here.
  const isGitRepository: CheckpointStore["Service"]["isGitRepository"] = Effect.fn(
    "CheckpointStore.isGitRepository",
  )(function* (cwd) {
    if ((yield* vcsRegistry.detect({ cwd, requestedKind: "git" })) !== null) return true;
    const git = yield* vcsRegistry.get("git");
    return (yield* git.detectRepository(cwd)) !== null;
  });

  const captureCheckpoint: CheckpointStore["Service"]["captureCheckpoint"] = Effect.fn(
    "captureCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.captureCheckpoint(input);
  });

  const resolveCleanHead: CheckpointStore["Service"]["resolveCleanHead"] = Effect.fn(
    "CheckpointStore.resolveCleanHead",
  )(function* (cwd) {
    const checkpoints = yield* resolveCheckpoints(cwd);
    return yield* checkpoints.resolveCleanHead(cwd);
  });

  const captureHeadCheckpoint: CheckpointStore["Service"]["captureHeadCheckpoint"] = Effect.fn(
    "CheckpointStore.captureHeadCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.captureHeadCheckpoint(input);
  });

  const hasCheckpointRef: CheckpointStore["Service"]["hasCheckpointRef"] = Effect.fn(
    "hasCheckpointRef",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.hasCheckpointRef(input);
  });

  const checkpointCommittedAt: CheckpointStore["Service"]["checkpointCommittedAt"] = Effect.fn(
    "CheckpointStore.checkpointCommittedAt",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.checkpointCommittedAt(input);
  });

  const copyCheckpointRef: CheckpointStore["Service"]["copyCheckpointRef"] = Effect.fn(
    "CheckpointStore.copyCheckpointRef",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.copyCheckpointRef(input);
  });

  const restoreCheckpoint: CheckpointStore["Service"]["restoreCheckpoint"] = Effect.fn(
    "restoreCheckpoint",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.restoreCheckpoint(input);
  });

  const prepareRestore: CheckpointStore["Service"]["prepareRestore"] = Effect.fn(
    "CheckpointStore.prepareRestore",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.prepareRestore?.(input) ?? Effect.undefined;
  });

  const checkRestoreIndex: CheckpointStore["Service"]["checkRestoreIndex"] = Effect.fn(
    "CheckpointStore.checkRestoreIndex",
  )(function* (cwd) {
    const checkpoints = yield* resolveCheckpoints(cwd);
    yield* checkpoints.checkRestoreIndex?.(cwd) ?? Effect.void;
  });

  const listCheckpointPaths: CheckpointStore["Service"]["listCheckpointPaths"] = Effect.fn(
    "CheckpointStore.listCheckpointPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.listCheckpointPaths(input);
  });

  const snapshotIndex: CheckpointStore["Service"]["snapshotIndex"] = Effect.fn(
    "CheckpointStore.snapshotIndex",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.snapshotIndex(input);
  });

  const diffCheckpoints: CheckpointStore["Service"]["diffCheckpoints"] = Effect.fn(
    "diffCheckpoints",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.diffCheckpoints(input);
  });

  const listAuthoredPaths: CheckpointStore["Service"]["listAuthoredPaths"] = Effect.fn(
    "listAuthoredPaths",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.listAuthoredPaths(input);
  });

  const deleteCheckpointRefs: CheckpointStore["Service"]["deleteCheckpointRefs"] = Effect.fn(
    "deleteCheckpointRefs",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.deleteCheckpointRefs(input);
  });

  const clearCheckpointRefs: CheckpointStore["Service"]["clearCheckpointRefs"] = Effect.fn(
    "CheckpointStore.clearCheckpointRefs",
  )(function* (input) {
    const checkpoints = yield* resolveCheckpoints(input.cwd);
    return yield* checkpoints.clearCheckpointRefs(input);
  });

  return CheckpointStore.of({
    isGitRepository,
    prepareProjectCheckpoint,
    captureCheckpoint,
    resolveCleanHead,
    captureHeadCheckpoint,
    hasCheckpointRef,
    checkpointCommittedAt,
    copyCheckpointRef,
    restoreCheckpoint,
    checkRestoreIndex,
    prepareRestore,
    readExternalIgnoreFingerprint: Effect.fn("CheckpointStore.readExternalIgnoreFingerprint")(
      function* (cwd) {
        return yield* resolveCheckpoints(cwd).pipe(
          Effect.flatMap(
            (checkpoints) =>
              checkpoints.readExternalIgnoreFingerprint?.(cwd) ?? Effect.succeed(null),
          ),
          Effect.orElseSucceed(() => null),
        );
      },
    ),
    listCheckpointPaths,
    snapshotIndex,
    diffCheckpoints,
    listAuthoredPaths,
    deleteCheckpointRefs,
    clearCheckpointRefs,
  });
});

export const layer = Layer.effect(CheckpointStore, make);
