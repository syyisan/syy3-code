import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";

/** Tells a sender that no request of this move, however late, can create the thread here. */
const REFUSED_FOR_GOOD = " Nothing of this move can arrive later.";
export const refusedForGood = (reason: string) => `${reason}${REFUSED_FOR_GOOD}`;
/** The reason in a refusal this environment's peer made for good, or null for any other failure. */
export const reasonRefusedForGood = (failure: OrchestratorMcpFailure) =>
  failure.message.endsWith(REFUSED_FOR_GOOD)
    ? failure.message.slice(0, -REFUSED_FOR_GOOD.length)
    : null;

/**
 * The checkout a handed-off thread works in here: its bundle, uploaded as a
 * pending attachment, applied in a new worktree of the project. A bundle that
 * cannot be applied is spent. One that was applied is spent only by `commit`,
 * so an import whose thread could not be written can use it again.
 */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly fenced: boolean;
      readonly uploadOwner: string;
      readonly bundle: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<
      ThreadImportService.ImportedWorkspace,
      OrchestratorMcpFailure | ThreadImportService.ThreadImportUploadError
    >;
  }
>()("t3/peer/handoff/HandoffImport") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  /** A bundle with its whole history would unpack into any repository, so this asks first. */
  const requireSameRepository = Effect.fn("HandoffImport.requireSameRepository")(function* (
    repoRoot: string,
    source: NonNullable<OrchestratorMcpThreadImportInput["bundle"]>["repository"],
  ) {
    if (source === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This move does not say which repository it comes from. Update both environments, then move the thread again.",
      });
    }
    if (yield* git.hasCommit({ repoRoot, commit: source.rootCommit })) return;
    // A shallow clone, or a branch with its own history, can still share the remote.
    const here = (yield* identities.resolve(repoRoot).pipe(Effect.orElseSucceed(() => null)))
      ?.canonicalKey;
    if (here !== undefined && here === source.canonicalKey) return;
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "The chosen project holds a different repository than this thread. Pick the project with the thread's repository, then move it again.",
    });
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    if (parseThreadSegmentFromAttachmentId(input.bundle.attachmentId) !== "pending") {
      return yield* new ThreadImportService.ThreadImportUploadError({
        reason: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(input.bundle.attachmentId, input.uploadOwner)) {
      return yield* new ThreadImportService.ThreadImportUploadError({
        reason: "Only the caller that prepared a pending upload can import it.",
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId: input.bundle.attachmentId,
    });
    if (bundlePath === null) {
      return yield* new ThreadImportService.ThreadImportUploadError({
        reason: "The bundle upload was not found. Upload it again.",
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(input.bundle.attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(input.bundle.attachmentId)),
    );
    return yield* Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
            new OrchestratorMcpFailure({
              // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
              code: "invalid_request",
              message: "Could not read server settings for this project. Try moving again.",
            }),
        ),
      );
      const worktreesSetting = currentSettings.worktreesDirectory;
      const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
        .worktreeSubmodules;
      const parent = resolveWorktreesDirectory(
        worktreesSetting,
        config.worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parent === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "This environment's worktree location is not usable. Fix it in Settings → Storage.",
        });
      }
      // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
      // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
      const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
      const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
      const preferred = path.join(parent, path.basename(input.repoRoot), name);
      // An earlier move of the same branch may still have its checkout there.
      const worktreePath = (yield* fileSystem
        .exists(preferred)
        .pipe(Effect.orElseSucceed(() => true)))
        ? `${preferred}-${input.handoffId.slice(0, 8)}`
        : preferred;
      const applied = yield* requireSameRepository(input.repoRoot, input.bundle.repository).pipe(
        Effect.andThen(
          git.apply({
            repoRoot: input.repoRoot,
            worktreePath,
            handoffId: input.handoffId,
            bundlePath,
            branch: input.bundle.branch,
            tip: input.bundle.tip,
            snapshot: input.bundle.snapshot,
            submodules,
            fenced: input.fenced,
            extras: input.subagentBranches,
          }),
        ),
        Effect.mapError((error) =>
          // A damaged upload refuses only this request: the next one may arrive whole. Its named
          // base can be damaged too, which reads the same as a base missing here.
          error._tag === "HandoffBundleUnreadableError" || error._tag === "HandoffMissingBaseError"
            ? new ThreadImportService.ThreadImportUploadError({ reason: error.message })
            : new OrchestratorMcpFailure({
                // Git setup failures occur before the imported thread is written.
                code: "invalid_request",
                message: error.message,
              }),
        ),
      );
      return {
        worktreePath,
        branch: applied.branch,
        undo: applied.undo,
        commit: cleanupPendingUpload,
      } satisfies ThreadImportService.ImportedWorkspace;
    }).pipe(Effect.tapError(() => cleanupPendingUpload));
  });

  return HandoffImport.of({ applyBundle });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
