import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";

it.effect("checks UNC workspace registration before realpath", () =>
  Effect.gen(function* () {
    const root = "\\\\files.test\\share\\project";
    const realPath = vi.fn((value: string) => Effect.succeed(value));
    const service = yield* KnownWorkspaces.make.pipe(
      Effect.provideService(FileSystem.FileSystem, FileSystem.makeNoop({ realPath })),
      Effect.provide(
        Layer.mergeAll(
          NodePath.layerWin32,
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest({}),
          Layer.mock(GitVcsDriver.GitVcsDriver)({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({
            listShells: () =>
              Effect.succeed([
                {
                  id: ProjectId.make("project-unc"),
                  title: "Project",
                  workspaceRoot: root,
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
              ]),
          }),
        ),
      ),
    );

    const unregistered = "\\\\files.test\\share\\project-other";
    const result = yield* service.assertContains(unregistered).pipe(Effect.flip);
    expect(realPath).not.toHaveBeenCalled();
    expect(result).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);

    yield* service.assertContains("//files.test/share/project/child/../");
    expect(realPath).toHaveBeenCalledWith(root);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-known-workspaces-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
