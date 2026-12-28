import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, type Project, ProjectId, ProjectMutationError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  ProjectConflictError,
  ProjectNotEmptyError,
  ProjectOperationError,
} from "./ProjectService.ts";
import { mutateProjectWithClone, projectMutationError } from "./ProjectMutation.ts";

const projectId = ProjectId.make("project-1");
const deletedProject: Project = {
  id: projectId,
  title: "kh-frontend",
  workspaceRoot: "/workspace/kh-frontend",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
};

describe("mutateProjectWithClone", () => {
  it.effect("keeps the clone when deletion is rejected", () =>
    Effect.gen(function* () {
      const rejected = new ProjectNotEmptyError({ projectId });
      const result = yield* mutateProjectWithClone(
        {
          create: () => Effect.die("unused"),
          update: () => Effect.die("unused"),
          delete: () => Effect.fail(rejected),
        },
        { discard: () => Effect.die("must not discard a project that still exists") },
        { type: "project.delete", commandId: CommandId.make("rejected-delete"), projectId },
      ).pipe(Effect.flip);

      expect(result).toBe(rejected);
    }),
  );

  it.effect("discards the clone record even when the caller disconnects mid-delete", () =>
    Effect.gen(function* () {
      const committed = yield* Deferred.make<void>();
      const finishDelete = yield* Deferred.make<void>();
      const discarded: Array<ProjectId> = [];
      const projects = {
        create: () => Effect.die("unused"),
        update: () => Effect.die("unused"),
        // The delete event is already durable while its post-commit cleanup runs.
        delete: () =>
          Deferred.succeed(committed, undefined).pipe(
            Effect.andThen(Deferred.await(finishDelete)),
            Effect.as(deletedProject),
          ),
      };
      const clones = {
        discard: (id: ProjectId) => Effect.sync(() => void discarded.push(id)),
      };

      const request = yield* mutateProjectWithClone(projects, clones, {
        type: "project.delete",
        commandId: CommandId.make("command-1"),
        projectId,
      }).pipe(Effect.forkChild);
      yield* Deferred.await(committed);
      // Delivered synchronously so it lands before the delete can finish.
      request.interruptUnsafe();
      yield* Deferred.succeed(finishDelete, undefined);
      yield* Fiber.await(request);

      expect(discarded).toEqual([projectId]);
    }),
  );
});

describe("projectMutationError", () => {
  const encode = Schema.encodeSync(Schema.fromJsonString(ProjectMutationError));
  const create = (workspaceRoot: string) => ({
    type: "project.create" as const,
    commandId: CommandId.make("create"),
    projectId,
    title: "Project",
    workspaceRoot,
  });

  it.effect("says why a folder was refused, only to callers that may read paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const paths = yield* WorkspacePaths.WorkspacePaths;
      const home = yield* HostProcess.HomeDirectory;
      const file = path.join(home, "file");
      const locked = path.join(home, "locked");
      const isWindows = (yield* HostProcess.Platform) === "win32";
      yield* fs.writeFileString(file, "");
      yield* fs.makeDirectory(locked, { mode: 0o500 });

      const cases = [
        {
          root: "~/missing",
          create: false,
          message: `The folder does not exist: ${path.join(home, "missing")}`,
        },
        { root: "~/file", create: true, message: `This is a file, not a folder: ${file}` },
        {
          root: "~/file/project",
          create: true,
          // Windows reports a missing folder here, so the create fails instead of the check.
          message: `Could not ${isWindows ? "create" : "open"} the folder ${path.join(file, "project")}: part of the path is a file, not a folder.`,
        },
        // Windows ignores the folder's mode.
        ...(isWindows
          ? []
          : [
              {
                root: "~/locked/project",
                create: true,
                message: `Could not create the folder ${path.join(locked, "project")}: the server does not have permission.`,
              },
            ]),
      ];
      for (const { root, create: createIfMissing, message } of cases) {
        const cause = yield* paths
          .normalizeWorkspaceRoot(root, { createIfMissing })
          .pipe(Effect.flip);
        const failure = new ProjectOperationError({
          operation: "normalize-workspace",
          projectId,
          workspaceRoot: root,
          cause,
        });
        expect(projectMutationError(create(root), failure, true).message).toBe(message);
        const hidden = projectMutationError(create(root), failure, false);
        expect(hidden.message).toBe("Failed to mutate project.");
        expect(encode(hidden)).not.toContain(home);
      }
    }).pipe(
      Effect.provide(
        WorkspacePaths.layer.pipe(
          Layer.provideMerge(
            Layer.effect(
              HostProcess.HomeDirectory,
              Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped()),
            ),
          ),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it("names an already added folder only to callers that may read paths", () => {
    const conflict = new ProjectConflictError({
      projectId,
      workspaceRoot: "/private/repo",
      conflictingProjectId: ProjectId.make("project-2"),
    });
    const mutation = create("~/repo");
    expect(projectMutationError(mutation, conflict, true).message).toBe(
      "This folder is already a project: /private/repo",
    );
    expect(encode(projectMutationError(mutation, conflict, false))).not.toContain("/private");
  });

  it("keeps an internal failure generic", () => {
    const failure = new ProjectOperationError({
      operation: "read-project",
      projectId,
      cause: new Error("database is locked"),
    });
    expect(projectMutationError(create("/x"), failure, true).message).toBe(
      "Failed to mutate project.",
    );
  });
});
