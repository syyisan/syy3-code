import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";

// Elsewhere `//tmp/x` opens `/tmp/x` while reading as a share, so a real link stands in for one.
it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
  "accepts a registered link on Windows and checks links in order",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-known-links-" });
      const at = (...names: ReadonlyArray<string>) => path.join(temp, ...names);
      for (const folder of ["share/docs", "other", "project/src"]) {
        yield* fileSystem.makeDirectory(at(folder), { recursive: true });
      }
      yield* fileSystem.symlink(`/${at("share")}`, at("linked"));
      for (const folder of ["project", "share", "."]) {
        yield* fileSystem.symlink(`/${at("other")}`, at(folder, "elsewhere"));
      }
      yield* fileSystem.symlink(at("project"), at("alias"));
      const realPath = vi.fn(fileSystem.realPath);
      const service = yield* KnownWorkspaces.make.pipe(
        Effect.provideService(FileSystem.FileSystem, { ...fileSystem, realPath }),
        Effect.provide(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerSettings.layerTest({}),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () =>
                Effect.succeed(
                  ["project", "linked"].map((name) => ({
                    id: ProjectId.make(name),
                    title: name,
                    workspaceRoot: at(name),
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  })),
                ),
            }),
          ),
        ),
      );

      for (const known of ["project", "project/src", "alias/src", "linked", "linked/docs"]) {
        yield* service.assertContains(at(known));
      }
      realPath.mockClear();
      for (const unknown of ["project/elsewhere", "linked/elsewhere", "elsewhere"]) {
        const error = yield* service.assertContains(at(unknown)).pipe(Effect.flip);
        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
      }
      expect(realPath.mock.calls.filter(([target]) => target.includes("elsewhere"))).toEqual([]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-known-workspaces-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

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
