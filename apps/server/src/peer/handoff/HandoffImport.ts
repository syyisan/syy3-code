import {
  type ChatAttachment,
  ChatAttachmentId,
  type EnvironmentId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  attachmentFileExtension,
  parseAttachmentFileExtension,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as AttachmentClaims from "../../orchestration-v2/AttachmentClaims.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffAttachments from "./HandoffAttachments.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

/** Tells a sender that no request of this move, however late, can create the thread here. */
const REFUSED_FOR_GOOD = " Nothing of this move can arrive later.";
export const refusedForGood = (reason: string) => `${reason}${REFUSED_FOR_GOOD}`;
/** The reason in a refusal this environment's peer made for good, or null for any other failure. */
export const reasonRefusedForGood = (failure: OrchestratorMcpFailure) =>
  failure.message.endsWith(REFUSED_FOR_GOOD)
    ? failure.message.slice(0, -REFUSED_FOR_GOOD.length)
    : null;

/** Tells a sender that this upload is no use any more and another one could still land. */
const UPLOAD_AGAIN = " Upload it again.";
export const wantsNewUpload = (failure: OrchestratorMcpFailure) =>
  failure.message.endsWith(UPLOAD_AGAIN);

/**
 * The checkout a handed-off thread works in here: its bundle, uploaded as a
 * pending attachment, applied in a new worktree of the project. A bundle that
 * cannot be applied is spent. One that was applied is spent only by `commit`,
 * so an import whose thread could not be written can use it again.
 */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    /**
     * Where a move lands: the project it names, or for a No project thread this environment's
     * own No project, with a new folder filled from the uploaded one.
     */
    readonly destination: (
      input: OrchestratorMcpThreadImportInput,
      sender: {
        readonly uploadOwner: string;
        /** Whether the move came over a link below full access. */
        readonly fenced: boolean;
      },
    ) => Effect.Effect<
      {
        readonly projectId: ProjectId;
        readonly workspace?: (
          threadId: ThreadId,
        ) => Effect.Effect<
          ThreadImportService.ImportedWorkspace,
          OrchestratorMcpFailure | ThreadImportService.ThreadImportUploadError
        >;
      },
      OrchestratorMcpFailure,
      ManagedProjectFolders.ManagedProjectFolders
    >;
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
    readonly conversation: (
      input: OrchestratorMcpThreadImportInput,
      uploadOwner: string,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      reserve: NonNullable<
        Parameters<typeof AttachmentClaims.claimPendingAttachments>[0]["reserve"]
      >,
    ) => Effect.Effect<
      ThreadImportService.ImportedConversation,
      OrchestratorMcpFailure | ThreadImportService.ThreadImportUploadError,
      DocumentText.DocumentText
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

  const pendingUpload = Effect.fn("HandoffImport.pendingUpload")(function* (
    attachmentId: string,
    uploadOwner: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new ThreadImportService.ThreadImportUploadError({
        reason: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new ThreadImportService.ThreadImportUploadError({
        reason: "Only the caller that prepared a pending upload can import it.",
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* new ThreadImportService.ThreadImportUploadError({
        reason: `The bundle upload was not found.${UPLOAD_AGAIN}`,
      });
    }
    const cleanupPendingUpload = deletePendingAttachment(attachmentId).pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.ignore,
      Effect.andThen(uploadOwners.forget(attachmentId)),
    );
    return { bundlePath, cleanupPendingUpload };
  });

  const conversation: HandoffImport["Service"]["conversation"] = Effect.fn(
    "HandoffImport.conversation",
  )(
    function* (input, uploadOwner, environmentId, threadId, reserve) {
      const invalid = (message: string) =>
        new OrchestratorMcpFailure({ code: "invalid_request", message });
      const uploads = input.conversationAttachments ?? [];
      const byId = new Map(uploads.map((upload) => [upload.id, upload]));
      const referenced = new Set(input.messages.flatMap((message) => message.attachmentIds ?? []));
      const messageIds = input.messages.flatMap((message) => message.sourceMessageId ?? []);
      if (
        byId.size !== uploads.length ||
        referenced.size !== byId.size ||
        new Set(messageIds).size !== messageIds.length ||
        new Set(uploads.map(({ uploadId }) => uploadId)).size !== uploads.length ||
        uploads.some(
          ({ id, uploadId }) =>
            !referenced.has(id) ||
            uploadId === input.scratch ||
            uploadId === input.bundle?.attachmentId,
        )
      )
        return yield* invalid(
          "The attachment references in this move do not match its conversation.",
        );
      if (
        uploads.reduce((total, attachment) => total + attachment.sizeBytes, 0) >
        HandoffGit.MAX_HANDOFF_BUNDLE_BYTES
      ) {
        return yield* invalid("The conversation attachments exceed the move limit.");
      }
      const checked = yield* Effect.forEach(uploads, (entry) =>
        Effect.gen(function* () {
          const { uploadId, name, type, sizeBytes } = entry;
          const ext = parseAttachmentFileExtension(uploadId);
          const mimeType = HandoffAttachments.attachmentMimeType(type, name, entry.mimeType);
          if (
            name !== HandoffAttachments.safeAttachmentName(name) ||
            (type === "file"
              ? ext !== attachmentFileExtension(name).slice(1)
              : ext !== null ||
                sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES ||
                !isProviderSendTurnSupportedImageMimeType(mimeType))
          )
            return yield* invalid("A moved attachment has an invalid name or type.");
          const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
            uploadId,
            uploadOwner,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ThreadImportService.ThreadImportUploadError({
                  reason: `A conversation attachment could not be opened.${UPLOAD_AGAIN}`,
                  cause,
                }),
            ),
          );
          const attachment: ChatAttachment = {
            id: ChatAttachmentId.make(uploadId),
            name,
            type,
            mimeType,
            sizeBytes,
            ...(type === "file" && entry.pastedText === true
              ? { source: { _tag: "pasted-text" as const } }
              : {}),
          };
          if (!(yield* HandoffAttachments.inspectAttachment(bundlePath, attachment))) {
            return yield* invalid("A moved attachment does not match its declared size or type.");
          }
          return { attachment, cleanupPendingUpload };
        }),
      );
      const { attachments, claimedPaths } = yield* AttachmentClaims.claimPendingAttachments({
        threadId,
        attachments: checked.map(({ attachment }) => attachment),
        reserve,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadImportService.ThreadImportUploadError({
              reason: `The conversation attachments could not be claimed.${UPLOAD_AGAIN}`,
              cause,
            }),
        ),
      );
      const undo = AttachmentClaims.releaseClaimedAttachments(claimedPaths).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      for (const attachment of attachments) {
        const finalPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        });
        if (
          finalPath === null ||
          !(yield* HandoffAttachments.inspectAttachment(finalPath, attachment))
        ) {
          yield* undo;
          return yield* invalid("A moved attachment changed during import.");
        }
      }
      return {
        messages: HandoffAttachments.remapConversation(
          input,
          environmentId,
          threadId,
          ThreadImportService.IMPORT_EVENT_PREFIX,
          new Map(uploads.map(({ id }, index) => [id, attachments[index]!])),
        ),
        undo,
        commit: Effect.forEach(checked, ({ cleanupPendingUpload }) => cleanupPendingUpload, {
          discard: true,
        }),
      };
    },
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(ServerConfig.ServerConfig, config),
  );

  const destination: HandoffImport["Service"]["destination"] = Effect.fn(
    "HandoffImport.destination",
  )(function* (input, { uploadOwner, fenced }) {
    const refused = (message: string) =>
      new OrchestratorMcpFailure({ code: "invalid_request", message });
    const { scratch } = input;
    if (scratch === undefined) {
      if (input.projectId === undefined)
        return yield* refused("A move needs a project or a No project folder.");
      return { projectId: input.projectId };
    }
    if (
      input.projectId !== undefined ||
      input.bundle !== undefined ||
      input.worktreePath !== undefined ||
      input.branch !== undefined ||
      input.subagentBranches !== undefined
    ) {
      return yield* refused(
        "A No project move picks its own folder and cannot include a Git checkout.",
      );
    }
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    // The errors name this machine's folders, which are not the sender's to know.
    const unavailable = (cause: Error) =>
      Effect.logWarning("handoff.scratch-unavailable", { cause }).pipe(
        Effect.andThen(
          refused(
            "The other machine cannot make a No project folder right now. Start a No project thread there to see why, then move this thread again.",
          ),
        ),
      );
    const { projectId } = yield* folders.ensureScratchProject.pipe(Effect.catch(unavailable));
    const workspace = Effect.fn("HandoffImport.applyScratch")(function* (threadId: ThreadId) {
      const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(scratch, uploadOwner).pipe(
        // Owners are forgotten on restart, so the sender starts over with a new upload.
        Effect.mapError((error) =>
          error.reason.endsWith(UPLOAD_AGAIN)
            ? error
            : new ThreadImportService.ThreadImportUploadError({
                reason: `${error.reason}${UPLOAD_AGAIN}`,
              }),
        ),
      );
      return yield* Effect.gen(function* () {
        const claimed = yield* folders
          .folderForThread({ projectId, threadId, text: input.title })
          .pipe(Effect.catch(unavailable));
        if (Option.isNone(claimed)) return yield* refused("Could not create a No project folder.");
        const folder = claimed.value;
        const undo = fileSystem.remove(folder, { recursive: true }).pipe(
          // Its path is not the sender's to know, so it is told here only.
          Effect.catch((cause) =>
            Effect.logWarning("handoff.scratch-folder-kept", { folder, cause }),
          ),
          Effect.as(null),
        );
        yield* HandoffScratch.unpack(bundlePath, folder, { fenced }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.onError(() => undo),
        );
        return {
          worktreePath: folder,
          branch: null,
          undo,
          commit: cleanupPendingUpload,
        } satisfies ThreadImportService.ImportedWorkspace;
      }).pipe(Effect.tapError(() => cleanupPendingUpload));
    });
    return { projectId, workspace };
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const { bundlePath, cleanupPendingUpload } = yield* pendingUpload(
      input.bundle.attachmentId,
      input.uploadOwner,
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

  return HandoffImport.of({ applyBundle, destination, conversation });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
