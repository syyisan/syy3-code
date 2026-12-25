import {
  EnvironmentId,
  type OrchestratorMcpThreadImportInput,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

const layerServices = Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
  Layer.provide(Layer.mock(HandoffGit.HandoffGit)({})),
  Layer.provide(Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({})),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
  Layer.provideMerge(VcsProcess.layer),
);
const layer = layerServices.pipe(Layer.provideMerge(NodeServices.layer));

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        repoRoot: "/unused",
        handoffId: "handoff",
        projectId: ProjectId.make("p1"),
        fenced: false,
        uploadOwner: "client:other",
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      _tag: "ThreadImportUploadError",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(Effect.provide(layer)),
);

const sender = { uploadOwner: "client:sender", fenced: false };
const scratchMove: OrchestratorMcpThreadImportInput = {
  source: {
    environmentId: EnvironmentId.make("elsewhere"),
    threadId: ThreadId.make("thread-there"),
    handoffId: "handoff-1",
  },
  title: "Moved",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  messages: [],
};

it.effect(
  "a No project folder lands beside a folder of the same name, and undo removes only it",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { attachmentsDir, baseDir } = yield* ServerConfig.ServerConfig;
      const handoffs = yield* HandoffImport.HandoffImport;
      const owners = yield* PendingUploadOwners.PendingUploadOwners;
      const scratch = path.join(baseDir, "scratch");
      const taken = path.join(scratch, "moved");
      yield* fs.makeDirectory(taken, { recursive: true });
      yield* fs.writeFileString(path.join(taken, "notes.md"), "mine");

      const sent = path.join(baseDir, "sent", "thread");
      yield* fs.makeDirectory(sent, { recursive: true });
      yield* fs.writeFileString(path.join(sent, "notes.md"), "theirs");
      const { bundlePath } = yield* HandoffScratch.pack(path.dirname(sent), sent, baseDir);
      const attachmentId = createPendingAttachmentId("tar");
      const upload = path.join(attachmentsDir, `${attachmentId}.tar`);
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.copyFile(bundlePath, upload);

      const layerFolders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
        // As the real one: a name is taken by making its folder, else the next one is tried.
        folderForThread: () =>
          fs.makeDirectory(taken).pipe(
            Effect.as(Option.some(taken)),
            Effect.catch(() => {
              const next = `${taken}-2`;
              return fs.makeDirectory(next).pipe(Effect.as(Option.some(next)), Effect.orDie);
            }),
          ),
      });
      const { projectId, workspace } = yield* handoffs
        .destination({ ...scratchMove, scratch: attachmentId }, sender)
        .pipe(Effect.provide(layerFolders));
      expect(projectId).toBe("scratch");

      // Another caller's upload, or one from before a restart, only asks for a new one.
      const lost = yield* workspace!(ThreadId.make("thread:import:1")).pipe(Effect.flip);
      expect(lost).toMatchObject({
        _tag: "ThreadImportUploadError",
        message: expect.stringMatching(/Upload it again\.$/),
      });
      expect(yield* fs.exists(upload)).toBe(true);

      yield* owners.record(attachmentId, "client:sender");
      const landed = yield* workspace!(ThreadId.make("thread:import:1"));
      expect(landed).toMatchObject({ worktreePath: `${taken}-2`, branch: null });
      expect(yield* fs.readFileString(path.join(landed.worktreePath, "notes.md"))).toBe("theirs");
      // The upload stays until the thread is written.
      expect(yield* fs.exists(upload)).toBe(true);
      expect(yield* landed.undo).toBeNull();
      expect(yield* fs.readDirectory(scratch)).toEqual(["moved"]);
      expect(yield* fs.readFileString(path.join(taken, "notes.md"))).toBe("mine");
      yield* landed.commit!;
      expect(yield* fs.exists(upload)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "a No project move that also names a checkout, or a move that names nothing, is refused",
  () =>
    Effect.gen(function* () {
      const handoffs = yield* HandoffImport.HandoffImport;
      const refused = (input: Partial<OrchestratorMcpThreadImportInput>) =>
        handoffs.destination({ ...scratchMove, ...input }, sender).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      expect(yield* refused({})).toContain("needs a project");
      for (const extra of [
        { projectId: ProjectId.make("other") },
        { worktreePath: "/etc" },
        { bundle: { attachmentId: "pending-1", branch: null, tip: "a", snapshot: "b" } },
      ])
        expect(yield* refused({ scratch: "pending-1", ...extra })).toContain(
          "picks its own folder",
        );
    }).pipe(
      Effect.provide(
        Layer.merge(
          layer,
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        ),
      ),
    ),
);

it.effect("a refused No project move does not name folders of this machine", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const attachmentId = createPendingAttachmentId("tar");
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.writeFileString(path.join(attachmentsDir, `${attachmentId}.tar`), "x");
    yield* owners.record(attachmentId, sender.uploadOwner);
    const input = { ...scratchMove, scratch: attachmentId };
    const unavailable = yield* handoffs.destination(input, sender).pipe(
      Effect.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          ensureScratchProject: Effect.fail(
            new ManagedProjectFolders.ScratchUnavailableError({
              baseDir: "/home/someone/state",
              repositoryRoot: "/home/someone",
            }),
          ),
        }),
      ),
      Effect.flip,
    );
    expect(unavailable.code).toBe("invalid_request");
    expect(unavailable.message).toContain("No project");
    expect(unavailable.message).not.toContain("/home");

    const { workspace } = yield* handoffs.destination(input, sender).pipe(
      Effect.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
          folderForThread: () =>
            Effect.fail(
              new ManagedProjectFolders.ScratchFolderError({
                folder: "/home/someone/state/scratch/moved",
                cause: new Error("EACCES /home/someone"),
              }),
            ),
        }),
      ),
    );
    const failed = yield* workspace!(ThreadId.make("thread:import:1")).pipe(Effect.flip);
    expect(failed.message).toContain("No project");
    expect(failed.message).not.toContain("/home");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** A move of a folder with one file, uploaded here, and the service that places it. */
const uploadedMove = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir, baseDir } = yield* ServerConfig.ServerConfig;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const sent = path.join(baseDir, "sent", "thread");
  const landing = path.join(baseDir, "scratch", "moved");
  yield* fs.makeDirectory(sent, { recursive: true });
  yield* fs.writeFileString(path.join(sent, "notes.md"), "theirs");
  const { bundlePath } = yield* HandoffScratch.pack(path.dirname(sent), sent, baseDir);
  const attachmentId = createPendingAttachmentId("tar");
  yield* fs.makeDirectory(attachmentsDir, { recursive: true });
  yield* fs.copyFile(bundlePath, path.join(attachmentsDir, `${attachmentId}.tar`));
  yield* owners.record(attachmentId, sender.uploadOwner);
  const folders = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/unused",
    ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("scratch") }),
    folderForThread: () =>
      fs
        .makeDirectory(landing, { recursive: true })
        .pipe(Effect.as(Option.some(landing)), Effect.orDie),
  });
  return { landing, folders, input: { ...scratchMove, scratch: attachmentId } };
});

it.effect("a link below full access brings no files, and leaves no folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const handoffs = yield* HandoffImport.HandoffImport;
    const { landing, folders, input } = yield* uploadedMove;
    const { workspace } = yield* handoffs
      .destination(input, { ...sender, fenced: true })
      .pipe(Effect.provide(folders));
    const refused = yield* workspace!(ThreadId.make("thread:import:1")).pipe(Effect.flip);
    expect(refused).toMatchObject({
      code: "invalid_request",
      message: HandoffScratch.FILES_NEED_FULL_ACCESS,
    });
    expect(yield* fs.exists(landing)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("a folder that cannot be removed again is not named to the sender", () =>
  Effect.gen(function* () {
    const real = yield* FileSystem.FileSystem;
    let locked = false;
    const fileSystem = FileSystem.make({
      ...real,
      remove: (target, options) =>
        Effect.suspend(() =>
          locked
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                }),
              )
            : real.remove(target, options),
        ),
    });
    yield* Effect.gen(function* () {
      const handoffs = yield* HandoffImport.HandoffImport;
      const { landing, folders, input } = yield* uploadedMove;
      const { workspace } = yield* handoffs
        .destination(input, sender)
        .pipe(Effect.provide(folders));
      const landed = yield* workspace!(ThreadId.make("thread:import:1"));
      locked = true;
      expect(yield* landed.undo).toBeNull();
      locked = false;
      expect(yield* real.exists(landing)).toBe(true);
    }).pipe(
      Effect.provide(
        layerServices.pipe(
          Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, fileSystem)),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
