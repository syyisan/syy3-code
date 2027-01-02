import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  EventId,
  isWorktreePlaceTaken,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderThreadId,
  TaskFolderError,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as LayoutCommandApprovals from "../workspace/LayoutCommandApprovals.ts";
import * as WorktreeRestore from "../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { withShareNames } from "../workspace/foreignShareLinks.testkit.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { withTurnStartLease } from "../workspace/workspaceLease.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const layerProjectMetadata = ProjectEnrichmentService.layer.pipe(
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
);
const layerRestore = WorktreeRestore.layerThreadWorktreeRestore.pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService.pipe(Layer.provide(layerProjectMetadata))),
  Layer.provideMerge(
    TaskFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(TaskFolderStore.layer, ProjectionStore.layer, LayoutCommandApprovals.layer),
      ),
      Layer.provide(ManagedPolicy.layerTest()),
    ),
  ),
);

const layerTest = layerRestore.pipe(
  Layer.provideMerge(TaskFolderStore.layer),
  Layer.provideMerge(ProjectStore.layer),
  Layer.provideMerge(layerRealGit),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const registerProject = Effect.fn("WorktreeRecovery.registerProject")(function* (
  workspaceRoot: string,
  trackedFolders: ReadonlyArray<ProjectTrackedFolder> = [],
) {
  const projectId = ProjectId.make(workspaceRoot);
  const projects = yield* ProjectStore.ProjectStoreV2;
  const at = "2026-03-24T00:00:00.000Z";
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    sequence: 1,
    occurredAt: at,
    eventId: EventId.make(`project:${projectId}`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Workspace",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders,
      createdAt: at,
      updatedAt: at,
    },
  });
  return projectId;
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const workspaceRoot = path.join(baseDir, "project");
  const worktreePath = path.join(worktreesDir, "project", "restore");
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "test.worktreeRecovery", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* fs.makeDirectory(workspaceRoot);
  yield* git(workspaceRoot, ["init", "-b", "main"]);
  yield* git(workspaceRoot, ["config", "user.name", "Test"]);
  yield* git(workspaceRoot, ["config", "user.email", "test@example.com"]);
  yield* git(workspaceRoot, ["commit", "--allow-empty", "-m", "base"]);
  const projectId = yield* registerProject(workspaceRoot);
  const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
  const thread = {
    id: ThreadId.make("restore"),
    projectId,
    worktreePath,
    branch: "feature/restore",
  };
  return { fs, path, baseDir, worktreesDir, workspaceRoot, worktreePath, git, restore, thread };
});

it.effect(
  "recovers the local or newest pushed thread tip, else the current branch, remote default, or detached HEAD",
  () =>
    Effect.gen(function* () {
      const {
        fs: fileSystem,
        path,
        baseDir: root,
        workspaceRoot,
        worktreePath,
        git,
        restore,
        thread,
      } = yield* fixture;
      const originRoot = path.join(root, "origin.git");
      const publishRoot = path.join(root, "publish.git");
      const branchConfig = (key: string) =>
        git(workspaceRoot, ["config", "--get", `branch.feature/restore.${key}`]).pipe(
          Effect.orElseSucceed(() => ""),
        );
      yield* git(root, ["init", "--bare", "-b", "main", originRoot]);
      const baseTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      yield* git(workspaceRoot, ["remote", "add", "origin", originRoot]);
      yield* git(workspaceRoot, ["push", "origin", "main"]);
      yield* git(workspaceRoot, ["remote", "set-head", "origin", "main"]);
      yield* git(workspaceRoot, ["worktree", "add", "-b", "feature/restore", worktreePath]);
      yield* fileSystem.writeFileString(path.join(worktreePath, "thread.txt"), "thread work");
      yield* git(worktreePath, ["add", "."]);
      yield* git(worktreePath, ["commit", "-m", "thread tip"]);
      const threadTip = yield* git(worktreePath, ["rev-parse", "HEAD"]);
      const newerTip = yield* git(workspaceRoot, [
        "commit-tree",
        `${threadTip}^{tree}`,
        "-p",
        threadTip,
        "-m",
        "newer thread tip",
      ]);
      yield* git(workspaceRoot, ["switch", "-c", "project-current"]);
      yield* fileSystem.writeFileString(
        path.join(workspaceRoot, "project.txt"),
        "new project code",
      );
      yield* git(workspaceRoot, ["add", "."]);
      yield* git(workspaceRoot, ["commit", "-m", "project tip"]);
      const projectTip = yield* git(workspaceRoot, ["rev-parse", "HEAD"]);
      assert.notEqual(projectTip, threadTip);
      // Tags must neither hide the thread branch nor select a different recovery tip.
      yield* git(workspaceRoot, ["tag", "feature/restore", projectTip]);
      yield* git(workspaceRoot, ["tag", "project-current", threadTip]);
      yield* git(workspaceRoot, ["tag", "origin/feature/restore", threadTip]);

      const expectedTips = {
        retained: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        // A failed removal can leave the folder behind with only dependencies inside.
        leftover: { tip: threadTip, file: "thread.txt", upstream: null, base: "" },
        deleted: { tip: projectTip, file: "project.txt", upstream: null, base: "project-current" },
        "pushed-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        // Deleting the branch also deletes its pushRemote override.
        "pushed-branch-push-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/publish/feature/restore",
          base: "",
        },
        "pushed-newer-primary": {
          tip: newerTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        pushed: {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-detached": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/origin/feature/restore",
          base: "",
        },
        "pushed-sole-remote": {
          tip: threadTip,
          file: "thread.txt",
          upstream: "refs/remotes/upstream/feature/restore",
          base: "",
        },
        detached: { tip: baseTip, file: null, upstream: null, base: "main" },
        // An orphan branch has no commit to start from, so the remote default wins.
        unborn: { tip: baseTip, file: null, upstream: null, base: "main" },
        "detached-no-remote": { tip: projectTip, file: "project.txt", upstream: null, base: "" },
      };
      // Reuse the workflow across turns so recovery cannot select a cached project branch.
      for (const [scenario, expected] of Object.entries(expectedTips)) {
        if (scenario === "pushed-push-remote") {
          yield* git(root, ["init", "--bare", "-b", "main", publishRoot]);
          yield* git(workspaceRoot, ["remote", "add", "publish", publishRoot]);
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "publish", `${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["push", "origin", `${baseTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "--all"]);
        }
        if (scenario === "pushed-branch-push-remote") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["config", "branch.feature/restore.pushRemote", "publish"]);
        }
        if (scenario === "pushed-newer-primary") {
          yield* git(workspaceRoot, ["config", "remote.pushDefault", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `${newerTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed") {
          yield* git(workspaceRoot, ["config", "--unset", "remote.pushDefault"]);
          yield* git(workspaceRoot, ["remote", "remove", "publish"]);
          yield* git(workspaceRoot, ["push", "origin", `+${threadTip}:refs/heads/feature/restore`]);
          yield* git(workspaceRoot, ["fetch", "origin"]);
        }
        if (scenario === "pushed-detached") {
          yield* git(workspaceRoot, ["switch", "--detach"]);
          assert.equal(yield* git(workspaceRoot, ["branch", "--show-current"]), "");
        }
        if (scenario === "pushed-sole-remote") {
          yield* git(workspaceRoot, ["remote", "rename", "origin", "upstream"]);
        }
        if (scenario === "detached") {
          yield* git(workspaceRoot, ["remote", "rename", "upstream", "origin"]);
          yield* git(workspaceRoot, ["push", "origin", "--delete", "feature/restore"]);
        }
        if (scenario === "unborn") {
          yield* git(workspaceRoot, ["switch", "--orphan", "gh-pages"]);
        }
        if (scenario === "detached-no-remote") {
          yield* git(workspaceRoot, ["switch", "--detach", "project-current"]);
          yield* git(workspaceRoot, ["remote", "remove", "origin"]);
        }
        yield* fileSystem.remove(worktreePath, { recursive: true });
        if (scenario === "leftover") {
          yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules"), {
            recursive: true,
          });
        }
        if (scenario !== "retained" && scenario !== "leftover") {
          yield* git(workspaceRoot, ["worktree", "prune"]);
          yield* git(workspaceRoot, ["branch", "-D", "feature/restore"]);
        }
        yield* restore.restore(thread);
        assert.equal(
          yield* git(worktreePath, ["branch", "--show-current"]),
          "feature/restore",
          scenario,
        );
        assert.equal(yield* git(worktreePath, ["rev-parse", "HEAD"]), expected.tip, scenario);
        for (const file of ["thread.txt", "project.txt"]) {
          assert.equal(
            yield* fileSystem.exists(path.join(worktreePath, file)),
            file === expected.file,
            scenario,
          );
        }
        assert.equal(
          yield* branchConfig("merge"),
          expected.upstream === null ? "" : "refs/heads/feature/restore",
          scenario,
        );
        if (expected.upstream !== null) {
          assert.equal(
            yield* git(worktreePath, ["rev-parse", "--symbolic-full-name", "@{upstream}"]),
            expected.upstream,
            scenario,
          );
        }
        assert.equal(yield* branchConfig("t3-merge-base"), expected.base, scenario);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([{ taskFolder: false }, { taskFolder: true }])(
  "refuses to recreate a worktree moved to a drive that is away (task folder: $taskFolder)",
  ({ taskFolder }) =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, git, restore, thread } =
        yield* fixture;
      const drive = path.join(baseDir, "drive");
      const moved = path.join(drive, "moved");
      // Git prints paths with "/" on Windows too.
      const movedInGit = moved.replaceAll("\\", "/");
      yield* fs.makeDirectory(drive);
      yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
      yield* git(workspaceRoot, ["worktree", "move", worktreePath, moved]);
      yield* fs.writeFileString(path.join(moved, "staged.txt"), "staged");
      yield* git(moved, ["add", "staged.txt"]);
      yield* fs.rename(drive, `${drive}-away`);
      if (taskFolder) {
        const store = yield* TaskFolderStore.TaskFolderStore;
        yield* store.put({
          root: worktreePath,
          projectId: thread.projectId,
          projectRoot: workspaceRoot,
          anchor: workspaceRoot,
          projectPath: worktreePath,
          projectIsWorktree: true,
          repositories: [],
        });
      }

      const refused = yield* restore.restore(thread).pipe(Effect.flip);

      assert.include(refused.message, "reconnect the drive");
      assert.isFalse(yield* fs.exists(path.join(worktreePath, ".git")));
      yield* fs.rename(`${drive}-away`, drive);
      assert.equal(yield* git(moved, ["status", "--porcelain"]), "A  staged.txt");

      // Git keeps the branch at the moved folder, so reconnecting it is not enough.
      const reachable = yield* restore.restore(thread).pipe(Effect.flip);
      const moveBack = `git -C "${workspaceRoot}" worktree move "${movedInGit}" "${worktreePath}"`;
      assert.include(reachable.message, moveBack);
      assert.notInclude(reachable.message, "reconnect the drive");
      yield* git(workspaceRoot, ["worktree", "move", moved, worktreePath]);
      yield* restore.restore(thread);
      assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "A  staged.txt");

      // Between drives Git cannot move a worktree; freeing its branch leaves the folder alone.
      yield* git(workspaceRoot, ["worktree", "move", worktreePath, moved]);
      yield* git(moved, ["commit", "-m", "Work done while moved"]);
      const freeBranch = `git -C "${movedInGit}" switch --detach`;
      yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
      const occupied = yield* restore.restore(thread).pipe(Effect.flip);
      assert.include(occupied.message, freeBranch);
      assert.notInclude(occupied.message, "worktree move");
      yield* git(moved, ["switch", "--detach"]);
      yield* restore.restore(thread);
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), thread.branch);
      assert.equal(yield* fs.readFileString(path.join(worktreePath, "staged.txt")), "staged");
      assert.equal(yield* fs.readFileString(path.join(moved, "staged.txt")), "staged");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(!symlinksSupported)(
  "keeps a worktree Git knows about while the drive that holds it is away",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, git, restore, thread } =
        yield* fixture;
      const drive = path.join(baseDir, "drive");
      yield* fs.makeDirectory(drive);
      yield* fs.makeDirectory(path.dirname(path.dirname(worktreePath)), { recursive: true });
      // The project's folder of worktrees sits on another drive.
      yield* fs.symlink(drive, path.dirname(worktreePath));
      yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
      yield* fs.writeFileString(path.join(worktreePath, "staged.txt"), "staged");
      yield* git(worktreePath, ["add", "staged.txt"]);
      yield* fs.rename(drive, `${drive}-away`);

      const refused = yield* restore.restore(thread).pipe(Effect.flip);

      assert.include(refused.message, "Check that its drive is connected");
      yield* fs.rename(`${drive}-away`, drive);
      yield* restore.restore(thread);
      assert.equal(yield* git(worktreePath, ["status", "--porcelain"]), "A  staged.txt");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("says to move a file out of a missing worktree's place", () =>
  Effect.gen(function* () {
    const { fs, path, worktreePath, restore, thread } = yield* fixture;
    yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
    yield* fs.writeFileString(worktreePath, "keep me");
    const refused = yield* restore.restore(thread).pipe(Effect.flip);
    assert.isTrue(isWorktreePlaceTaken(refused.message), refused.message);
    assert.equal(yield* fs.readFileString(worktreePath), "keep me");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("says a repository's place in a task folder holds files, and leaves them", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const api = path.join(worktreePath, "api");
    const notes = path.join(api, "notes.md");
    yield* fs.makeDirectory(api, { recursive: true });
    yield* fs.writeFileString(notes, "keep me");
    yield* (yield* TaskFolderStore.TaskFolderStore).put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: baseDir,
      anchor: baseDir,
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ repositoryPath: workspaceRoot, worktreePath: api, name: "api" }],
    });
    const refused = yield* restore.restore(thread).pipe(Effect.flip);
    assert.include(refused.message, api);
    assert.isTrue(isWorktreePlaceTaken(refused.message), refused.message);
    assert.equal(yield* fs.readFileString(notes), "keep me");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not suggest moving the project's own checkout when it holds the branch", () =>
  Effect.gen(function* () {
    const { git, workspaceRoot, restore, thread } = yield* fixture;
    yield* git(workspaceRoot, ["switch", "-c", thread.branch]);
    const refused = yield* restore.restore(thread).pipe(Effect.flip);
    assert.include(refused.message, "switch --detach");
    assert.notInclude(refused.message, "worktree move");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a managed non-Git directory with user files intact", () =>
  Effect.gen(function* () {
    const { fs, path, worktreePath, restore, thread } = yield* fixture;
    const findRemovedWorktree = yield* WorktreeRestore.makeFindRemovedWorktree();
    yield* fs.makeDirectory(path.join(worktreePath, "node_modules"), { recursive: true });
    assert.deepStrictEqual(yield* findRemovedWorktree(thread), Option.some(worktreePath));
    const notes = path.join(worktreePath, "notes.md");
    yield* fs.writeFileString(notes, "keep me");
    assert.isTrue(Option.isNone(yield* findRemovedWorktree(thread)));
    yield* restore.restore(thread);
    assert.equal(yield* fs.readFileString(notes), "keep me");
    assert.isFalse(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "looks at nothing a worktree's links lead to on another share",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, thread } = yield* fixture;
      const share = path.join(baseDir, "share");
      yield* fs.makeDirectory(share);
      const store = yield* TaskFolderStore.TaskFolderStore;
      const project = path.dirname(worktreePath);
      const opened: Array<string> = [];
      let link = "";
      const note = (target: string) => {
        if (target === link || target.startsWith(`${link}/`)) opened.push(target);
      };
      const recording = FileSystem.FileSystem.of({
        ...fs,
        exists: (target) => Effect.suspend(() => (note(target), fs.exists(target))),
        stat: (target) => Effect.suspend(() => (note(target), fs.stat(target))),
        realPath: (target) => Effect.suspend(() => (note(target), fs.realPath(target))),
        readDirectory: (target) => Effect.suspend(() => (note(target), fs.readDirectory(target))),
        readFileString: (target) => Effect.suspend(() => (note(target), fs.readFileString(target))),
      });
      const onWindows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, recording),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
      const restore = yield* onWindows(
        WorktreeRestore.makeRestoreMissingWorktree(() => Effect.void),
      );
      const findRemoved = yield* onWindows(WorktreeRestore.makeFindRemovedWorktree());
      const isManaged = yield* onWindows(makeIsManagedWorktreePath);
      for (const name of [
        path.join(worktreePath, ".git"),
        path.join(worktreePath, "node_modules"),
        worktreePath,
        project,
      ]) {
        link = name;
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.symlink(`/${share}`, link);
        assert.isTrue(Option.isNone(yield* onWindows(findRemoved(thread))), name);
        const replaced = !name.endsWith("node_modules");
        if (replaced) {
          // Turn start and terminals run in the folder once this succeeds.
          const refused = yield* onWindows(restore(thread)).pipe(Effect.flip);
          assert.include(refused.message, "may lead onto another network share", name);
          if (!name.endsWith(".git")) {
            assert.isFalse(yield* onWindows(isManaged(worktreePath)), name);
          }
        } else {
          assert.isUndefined(yield* onWindows(restore(thread)), name);
        }
        assert.deepEqual(opened, [], name);
        assert.equal(yield* fs.readLink(link), `/${share}`);
        assert.deepEqual(yield* fs.readDirectory(share), []);
        yield* fs.remove(link);
        yield* fs.remove(project, { recursive: true, force: true });
      }

      // The project's folder in a task folder, which the thread's own folder is not on the way to.
      for (const projectIsWorktree of [true, false]) {
        link = path.join(worktreePath, "app");
        yield* fs.makeDirectory(worktreePath, { recursive: true });
        yield* fs.symlink(`/${share}`, link);
        yield* store.put({
          root: worktreePath,
          projectId: thread.projectId,
          projectRoot: workspaceRoot,
          anchor: baseDir,
          projectPath: link,
          projectIsWorktree,
          repositories: [],
        });
        assert.isTrue(Option.isNone(yield* onWindows(findRemoved(thread))));
        const refused = yield* onWindows(restore(thread)).pipe(Effect.flip);
        assert.include(refused.message, "may lead onto another network share");
        assert.deepEqual(opened, []);
        yield* fs.remove(link);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "finishes an interrupted checkout only through a Git directory the repository can hold",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, git, thread } = yield* fixture;
      const share = path.join(baseDir, "share");
      yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
      const admin = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
      const markIn = (gitDir: string) => path.join(gitDir, "t3-submodules-pending");
      yield* fs.makeDirectory(share);
      yield* fs.writeFileString(markIn(share), "");
      const linkIn = path.join(workspaceRoot, ".git", "worktrees", "elsewhere");
      yield* fs.symlink(`/${share}`, linkIn);
      const opened: Array<string> = [];
      const inShare = (target: string) =>
        [share, `/${share}`, linkIn].some((root) => target.startsWith(root));
      const note = (target: string) => {
        if (inShare(target)) opened.push(target);
      };
      const recording = FileSystem.FileSystem.of({
        ...fs,
        exists: (target) => Effect.suspend(() => (note(target), fs.exists(target))),
        remove: (target, options) =>
          Effect.suspend(() => (note(target), fs.remove(target, options))),
      });
      const restored = Effect.fnUntraced(function* (gitDir: string, workspace: string) {
        yield* fs.writeFileString(path.join(worktreePath, ".git"), `gitdir: ${gitDir}\n`);
        const projectId = yield* registerProject(workspace).pipe(
          Effect.orElseSucceed(() => ProjectId.make(workspace)),
        );
        const onWindows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(FileSystem.FileSystem, recording),
            Effect.provideService(Path.Path, withShareNames(path)),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
        const restore = yield* onWindows(
          WorktreeRestore.makeRestoreMissingWorktree(() => Effect.void),
        );
        // A turn that may not start finishes nothing either.
        return yield* onWindows(restore({ ...thread, projectId })).pipe(
          Effect.map((result) => result !== undefined),
          Effect.orElseSucceed(() => false),
        );
      });

      for (const gitDir of [
        `/${share}`,
        linkIn,
        path.relative(worktreePath, linkIn),
        // A link in place of the mark itself.
        admin,
      ]) {
        if (gitDir === admin) yield* fs.symlink(`/${markIn(share)}`, markIn(admin));
        assert.isFalse(yield* restored(gitDir, workspaceRoot), gitDir);
        assert.deepEqual(opened, [], gitDir);
        assert.isTrue(yield* fs.exists(markIn(share)), gitDir);
      }
      yield* fs.remove(markIn(admin));

      // The repository's own Git directory, also where the repository is itself on a share.
      for (const [gitDir, workspace] of [
        [admin, workspaceRoot],
        [`/${admin}`, `/${workspaceRoot}`],
      ] as const) {
        yield* fs.writeFileString(markIn(admin), "");
        assert.isTrue(yield* restored(gitDir, workspace), gitDir);
        assert.isFalse(yield* fs.exists(markIn(admin)), gitDir);
      }
      // A project that is a worktree of a repository on a share.
      const linked = path.join(baseDir, "linked");
      yield* fs.makeDirectory(linked);
      yield* git(workspaceRoot, ["worktree", "add", "--detach", path.join(linked, "project")]);
      const linkedAdmin = yield* git(path.join(linked, "project"), [
        "rev-parse",
        "--absolute-git-dir",
      ]);
      yield* fs.writeFileString(path.join(linked, "project", ".git"), `gitdir: /${linkedAdmin}\n`);
      yield* fs.writeFileString(markIn(admin), "");
      assert.isTrue(yield* restored(`/${admin}`, path.join(linked, "project")));
      assert.isFalse(yield* fs.exists(markIn(admin)));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "runs in a worktree linked onto the share its project is on",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, worktreePath, thread } = yield* fixture;
      const share = path.join(baseDir, "share");
      yield* fs.makeDirectory(share);
      yield* fs.makeDirectory(path.dirname(worktreePath), { recursive: true });
      yield* fs.symlink(`/${share}`, worktreePath);
      const projectId = yield* registerProject(`/${baseDir}/project`);
      yield* Effect.gen(function* () {
        const restore = yield* WorktreeRestore.makeRestoreMissingWorktree(() => Effect.void);
        assert.isUndefined(yield* restore({ ...thread, projectId }));
        assert.include((yield* restore(thread).pipe(Effect.flip)).message, "another network share");
        // So is a `.git` link there, or any in a checkout kept outside the worktrees directory.
        yield* fs.remove(worktreePath);
        const outside = path.join(baseDir, "outside");
        for (const checkout of [worktreePath, outside]) {
          yield* fs.makeDirectory(checkout);
          yield* fs.symlink(`/${share}`, path.join(checkout, ".git"));
        }
        assert.isUndefined(yield* restore({ ...thread, projectId }));
        assert.isUndefined(yield* restore({ ...thread, worktreePath: outside }));
      }).pipe(
        Effect.provideService(Path.Path, withShareNames(path)),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "restores where the worktrees directory itself links onto another share",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, worktreesDir, worktreePath, restore, thread } = yield* fixture;
      const share = path.join(baseDir, "share");
      yield* fs.makeDirectory(share);
      yield* fs.remove(worktreesDir, { recursive: true, force: true });
      yield* fs.symlink(`/${share}`, worktreesDir);
      yield* Effect.gen(function* () {
        const isManaged = yield* makeIsManagedWorktreePath;
        assert.isTrue(yield* isManaged(worktreePath));
        // Before the first worktree there is no directory to resolve.
        yield* fs.remove(worktreesDir);
        assert.isTrue(yield* isManaged(worktreePath));
        yield* fs.symlink(`/${share}`, worktreesDir);
        yield* restore.restore(thread);
      }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "judges the folder a terminal opens in, not only the thread's worktree",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, thread } = yield* fixture;
      const share = path.join(baseDir, "share");
      const app = path.join(worktreePath, "app");
      const api = path.join(worktreePath, "api");
      const sub = path.join(app, "sub");
      const outside = path.join(baseDir, "outside");
      yield* fs.makeDirectory(share);
      yield* fs.makeDirectory(app, { recursive: true });
      for (const link of [api, sub, outside]) yield* fs.symlink(`/${share}`, link);
      const store = yield* TaskFolderStore.TaskFolderStore;
      const refusals = Effect.fnUntraced(function* (projectRoot: string, repositoryPath: string) {
        yield* store.put({
          root: worktreePath,
          projectId: thread.projectId,
          projectRoot,
          anchor: baseDir,
          projectPath: app,
          projectIsWorktree: true,
          repositories: [{ repositoryPath, worktreePath: api, name: "api" }],
        });
        const restore = yield* WorktreeRestore.ThreadWorktreeRestore;
        const refused: Array<string> = [];
        for (const folder of [app, api, sub, outside]) {
          const refusal = yield* restore.refusal({ ...thread, worktreePath: app }, folder);
          if (refusal !== undefined) refused.push(folder);
        }
        return refused;
      });
      yield* Effect.gen(function* () {
        // A repository inside the project allows no share of its own.
        const named = `/${workspaceRoot}`;
        assert.deepEqual(yield* refusals(named, `${named}/api`), [api, sub]);
        // A repository added from a share keeps its worktree usable there.
        assert.deepEqual(yield* refusals(workspaceRoot, `/${baseDir}/added`), [sub]);
      }).pipe(
        Effect.provide(
          Layer.fresh(WorktreeRestore.layerThreadWorktreeRestore).pipe(
            Layer.provide(Layer.succeed(Path.Path, withShareNames(path))),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "runs in a worktree only where its Git directory stays on a share of its project",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, git, thread } = yield* fixture;
      yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
      const admin = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
      const share = path.join(baseDir, "share");
      const local = path.join(baseDir, "local-git");
      const sub = path.join(worktreePath, "sub");
      const outside = path.join(baseDir, "outside");
      const inProject = path.join(workspaceRoot, "packages");
      const linked = path.join(baseDir, "linked");
      for (const folder of [share, local, sub, outside, inProject]) yield* fs.makeDirectory(folder);
      yield* git(workspaceRoot, ["worktree", "add", "--detach", linked]);
      const linkedAdmin = yield* git(linked, ["rev-parse", "--absolute-git-dir"]);
      yield* fs.writeFileString(path.join(linked, ".git"), `gitdir: /${linkedAdmin}\n`);
      yield* fs.writeFileString(path.join(local, "commondir"), `/${share}\n`);
      const pointAt = (checkout: string, gitDir: string) =>
        fs.writeFileString(path.join(checkout, ".git"), `gitdir: ${gitDir}\n`);
      yield* pointAt(outside, `/${share}`);

      const run = Effect.fnUntraced(function* (
        gitDir: string,
        workspace: string,
        platform: NodeJS.Platform = "win32",
        changes: Partial<typeof thread> | { readonly branch: null } = {},
      ) {
        yield* pointAt(worktreePath, gitDir);
        const projectId = yield* registerProject(workspace).pipe(
          Effect.orElseSucceed(() => ProjectId.make(workspace)),
        );
        return yield* Effect.gen(function* () {
          const service = yield* WorktreeRestore.ThreadWorktreeRestore;
          const started = { ...thread, projectId, ...changes };
          const turn = yield* Effect.exit(service.restore(started));
          const below = yield* service.refusal(started, sub);
          return [turn._tag === "Success", below === undefined];
        }).pipe(
          Effect.provide(
            Layer.fresh(WorktreeRestore.layerThreadWorktreeRestore).pipe(
              Layer.provide(Layer.succeed(Path.Path, withShareNames(path))),
            ),
          ),
          Effect.provideService(HostProcess.Platform, platform),
        );
      });

      assert.deepEqual(yield* run(admin, workspaceRoot), [true, true]);
      for (const gitDir of [`/${share}`, local]) {
        assert.deepEqual(yield* run(gitDir, workspaceRoot), [false, false], gitDir);
        assert.deepEqual(yield* run(gitDir, workspaceRoot, "linux"), [true, true], gitDir);
        assert.deepEqual(
          yield* run(gitDir, workspaceRoot, "win32", { branch: null }),
          [false, false],
          gitDir,
        );
      }
      // The project on a share, a subfolder of a repository there, or a worktree of one.
      for (const workspace of [`/${workspaceRoot}`, `/${inProject}`, linked]) {
        assert.deepEqual(yield* run(`/${admin}`, workspace), [true, true], workspace);
      }
      // A worktree kept outside the worktrees directory is where its owner chose.
      assert.deepEqual(yield* run(admin, workspaceRoot, "win32", { worktreePath: outside }), [
        true,
        true,
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "judges a terminal's folder by the project that holds it",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath, thread } = yield* fixture;
      const share = path.join(baseDir, "share");
      const plain = path.join(workspaceRoot, "plain");
      const linkOut = path.join(workspaceRoot, "out");
      const linkAdded = path.join(workspaceRoot, "added");
      const home = path.join(baseDir, "home");
      const elsewhere = path.join(baseDir, "elsewhere");
      const worktreeOut = path.join(worktreePath, "out");
      yield* fs.makeDirectory(path.join(share, "app"), { recursive: true });
      yield* fs.makeDirectory(plain);
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      for (const link of [linkOut, home, elsewhere, worktreeOut]) {
        yield* fs.symlink(`/${share}`, link);
      }
      yield* fs.symlink(`/${baseDir}/tracked`, linkAdded);
      yield* fs.makeDirectory(path.join(baseDir, "tracked"));
      // A project reached through the user's own link, and one on a share.
      yield* registerProject(path.join(home, "app"));
      const refused = Effect.fnUntraced(function* () {
        const { refusal } = yield* WorktreeRestore.ThreadWorktreeRestore;
        const folders = [
          workspaceRoot,
          plain,
          path.join(home, "app"),
          `/${share}/app`,
          elsewhere,
          worktreePath,
          linkOut,
          path.join(linkOut, "app"),
          worktreeOut,
        ];
        const found: Array<string> = [];
        for (const folder of folders) {
          for (const owner of [null, { ...thread, worktreePath: null }]) {
            if ((yield* refusal(owner, folder)) !== undefined) {
              found.push(`${owner === null ? "no thread" : "no worktree"}: ${folder}`);
            }
          }
        }
        return found;
      });
      const onShares = Layer.fresh(WorktreeRestore.layerThreadWorktreeRestore).pipe(
        Layer.provide(Layer.succeed(Path.Path, withShareNames(path))),
      );
      const refusedOn = (platform: NodeJS.Platform) =>
        refused().pipe(
          Effect.provide(onShares),
          Effect.provideService(HostProcess.Platform, platform),
        );
      assert.deepEqual(
        yield* refusedOn("win32"),
        [linkOut, path.join(linkOut, "app"), worktreeOut].flatMap((folder) => [
          `no thread: ${folder}`,
          `no worktree: ${folder}`,
        ]),
      );
      assert.deepEqual(yield* refusedOn("linux"), []);
      // A worktree its owner keeps there, whole or in part.
      yield* Effect.gen(function* () {
        const { refusal } = yield* WorktreeRestore.ThreadWorktreeRestore;
        const kept = { ...thread, worktreePath: linkOut };
        for (const folder of [linkOut, path.join(linkOut, "app")]) {
          assert.isUndefined(yield* refusal(kept, folder), folder);
        }
      }).pipe(Effect.provide(onShares), Effect.provideService(HostProcess.Platform, "win32"));

      // Folders added by hand bring their share; one the server found does not.
      const added = { path: `/${baseDir}/tracked`, name: "tracked" };
      const judge = Effect.gen(function* () {
        const { refusal } = yield* WorktreeRestore.ThreadWorktreeRestore;
        return (yield* refusal(null, linkAdded)) === undefined;
      }).pipe(Effect.provide(onShares), Effect.provideService(HostProcess.Platform, "win32"));
      yield* registerProject(path.join(baseDir, "second"), [{ ...added, discovered: true }]);
      assert.isFalse(yield* judge);
      yield* registerProject(path.join(baseDir, "third"), [added]);
      assert.isTrue(yield* judge);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "asks only projects on the share a terminal's folder leads to, and says when its own is away",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, workspaceRoot, worktreePath } = yield* fixture;
      // The first two segments name the share, so each top folder of the test is its own.
      const shares = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-share-" });
      const other = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-other-" });
      const gone = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-gone-" });
      const onShare = path.join(shares, "app");
      const unrelated = path.join(other, "app");
      const link = path.join(workspaceRoot, "out");
      const linkUnrelated = path.join(baseDir, "linked-other");
      yield* fs.makeDirectory(onShare);
      yield* fs.makeDirectory(unrelated);
      yield* fs.symlink(`/${onShare}`, link);
      yield* fs.symlink(`/${unrelated}`, linkUnrelated);
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      yield* fs.writeFileString(path.join(worktreePath, ".git"), `gitdir: /${onShare}\n`);
      const away = `/${gone}/away`;
      for (const root of [`/${unrelated}`, linkUnrelated, away]) yield* registerProject(root);
      const opened: Array<string> = [];
      const note = (target: string) => {
        if (target.includes(other) || target.startsWith(linkUnrelated)) opened.push(target);
      };
      const watched: FileSystem.FileSystem = {
        ...fs,
        realPath: (target) => Effect.suspend(() => (note(target), fs.realPath(target))),
        exists: (target) => Effect.suspend(() => (note(target), fs.exists(target))),
        readFileString: (target, encoding) =>
          Effect.suspend(() => (note(target), fs.readFileString(target, encoding))),
      };
      const judge = (folder: string) =>
        Effect.gen(function* () {
          return yield* (yield* WorktreeRestore.ThreadWorktreeRestore).refusal(null, folder);
        }).pipe(
          Effect.provide(
            Layer.fresh(WorktreeRestore.layerThreadWorktreeRestore).pipe(
              Layer.provide(Layer.succeed(Path.Path, withShareNames(path))),
              Layer.provide(Layer.succeed(FileSystem.FileSystem, watched)),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "win32"),
        );
      assert.deepEqual(yield* judge(link), { entry: link, unresolved: false });
      assert.deepEqual(yield* judge(worktreePath), {
        entry: path.join(worktreePath, ".git"),
        unresolved: false,
      });
      assert.deepEqual(yield* judge(away), { entry: away, unresolved: true });
      assert.deepEqual(opened, []);

      yield* registerProject(`/${onShare}`);
      assert.isUndefined(yield* judge(link));
      assert.isUndefined(yield* judge(worktreePath));
      assert.deepEqual(opened, []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it("shows no detail of a restore failure that may carry raw Git output", () => {
  const cause = new TaskFolderError({
    operation: "create",
    detail: "Could not restore the worktrees: https://user:hunter2@example.com/repo.git",
    cause: new Error("hunter2"),
  });
  const restored = new WorktreeRestore.WorktreeRecreateError({
    worktreePath: "/worktrees/restore",
    branch: "feature/restore",
    cause,
  });
  assert.notInclude(restored.message, "hunter2");
  const rewound = CheckpointRollbackService.rollbackFailureClientMessage(
    new CheckpointRollbackService.CheckpointRollbackExecutionError({
      reason: "unexpected-failure",
      threadId: ThreadId.make("thread"),
      providerThreadId: ProviderThreadId.make("provider-thread"),
      checkpointId: CheckpointId.make("checkpoint"),
      cause,
    }),
  );
  assert.notInclude(rewound, "hunter2");
});

it.effect(
  "only recreates missing worktrees one repository and branch deep inside the managed root",
  () =>
    Effect.gen(function* () {
      const { fs, path, baseDir, worktreesDir, workspaceRoot, restore, thread } = yield* fixture;
      const outside = path.join(baseDir, "outside");
      yield* fs.makeDirectory(outside);
      yield* fs.makeDirectory(worktreesDir, { recursive: true });
      yield* fs.symlink(outside, path.join(worktreesDir, "escape"));
      for (const worktreePath of [
        path.join(workspaceRoot, ".git", "missing"),
        path.join(worktreesDir, "escape", "missing"),
        path.join(outside, "missing"),
        path.join(worktreesDir, "project", "restore", "nested"),
        path.join("project", "restore"),
        `${worktreesDir}/project/../../unmanaged`,
      ]) {
        yield* restore.restore({ ...thread, worktreePath });
        assert.isFalse(yield* fs.exists(worktreePath), worktreePath);
      }
      const realManaged = path.join(baseDir, "real-worktrees");
      yield* fs.remove(path.join(worktreesDir, "escape"));
      yield* fs.remove(worktreesDir, { recursive: true });
      yield* fs.makeDirectory(realManaged);
      yield* fs.symlink(realManaged, worktreesDir);
      const worktreePath = path.join(realManaged, "project", "restore");
      yield* restore.restore({ ...thread, worktreePath });
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    }).pipe(Effect.provide(layerTest)),
);

it.effect("recreates missing Scratch folders only in the Scratch root", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, restore, thread } = yield* fixture;
    const scratch = path.join(baseDir, "scratch");
    yield* fs.makeDirectory(scratch);
    const projectId = yield* registerProject(scratch);
    const worktreePath = path.join(scratch, "notes");
    yield* restore.restore({ ...thread, projectId, worktreePath, branch: null });
    assert.deepEqual(yield* fs.readDirectory(worktreePath), []);
    // Initialize Git in the Scratch root gives its threads a branch.
    const findRemovedWorktree = yield* WorktreeRestore.makeFindRemovedWorktree();
    assert.isTrue(Option.isNone(yield* findRemovedWorktree({ worktreePath, branch: "main" })));
    const outside = path.join(workspaceRoot, "notes");
    yield* restore.restore({ ...thread, worktreePath: outside, branch: null });
    assert.isFalse(yield* fs.exists(outside));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "serializes recreation under the workspace lease and leaves setup pending across rebuilds",
  () =>
    Effect.gen(function* () {
      const { fs, path, worktreePath, restore, thread } = yield* fixture;
      const entered = yield* Deferred.make<void>();
      const started = yield* withTurnStartLease(
        worktreePath,
        Effect.gen(function* () {
          const starting = yield* restore
            .restore(thread)
            .pipe(
              Effect.ensuring(Deferred.succeed(entered, undefined)),
              Effect.forkChild({ startImmediately: true }),
            );
          assert.isFalse(yield* Deferred.isDone(entered));
          assert.isFalse(yield* fs.exists(worktreePath));
          return starting;
        }),
      );
      yield* Fiber.join(started);
      assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
      yield* Effect.gen(function* () {
        const restarted = yield* WorktreeRestore.ThreadWorktreeRestore;
        assert.equal((yield* restarted.pendingSetup(thread))?.worktreePath, worktreePath);
        yield* restarted.setupDone(worktreePath);
        assert.isUndefined(yield* restore.pendingSetup(thread));
      }).pipe(Effect.provide(Layer.fresh(layerRestore)));
    }).pipe(Effect.provide(layerTest)),
);

it.live("gives the next turn a whole checkout after a worktree removal is stopped", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    // Enough files that the removal is still moving them when it is stopped.
    yield* Effect.forEach(
      Array.from({ length: 200 }, (_, index) => path.join(workspaceRoot, "src", `${index}`)),
      (directory) =>
        fs.makeDirectory(directory, { recursive: true }).pipe(
          Effect.andThen(
            Effect.forEach(
              Array.from({ length: 50 }, (_, index) => path.join(directory, `${index}.txt`)),
              (file) => fs.writeFileString(file, "tracked\n"),
              { discard: true },
            ),
          ),
        ),
      { concurrency: 8, discard: true },
    );
    yield* git(workspaceRoot, ["add", "."]);
    yield* git(workspaceRoot, ["commit", "-m", "files"]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);

    const driver = yield* GitVcsDriver.GitVcsDriver;
    const watching = yield* Deferred.make<void>();
    const moving = yield* fs
      .watch(path.join(worktreePath, "src"), {
        onReady: () => Deferred.doneUnsafe(watching, Effect.void),
      })
      .pipe(Stream.runHead, Effect.forkScoped);
    yield* Deferred.await(watching);
    const removal = yield* driver
      .removeWorktree({ cwd: workspaceRoot, path: worktreePath, force: true })
      .pipe(Effect.forkScoped);
    yield* Fiber.join(moving);
    // Closing the client or quitting the server interrupts the removal like this.
    yield* Fiber.interrupt(removal);

    yield* restore.restore(thread);
    const missing = yield* git(worktreePath, ["ls-files", "--deleted"]);
    assert.equal(missing.split("\n").filter(Boolean).length, 0);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("keeps files written since a worktree removal was stopped", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
    const aside = `${worktreePath}.removing-abc123`;
    yield* fs.makeDirectory(path.join(worktreePath, "src"));
    yield* fs.makeDirectory(path.join(aside, "src"), { recursive: true });
    yield* fs.writeFileString(path.join(worktreePath, "src", "both.txt"), "new\n");
    yield* fs.writeFileString(path.join(aside, "src", "both.txt"), "old\n");
    yield* fs.writeFileString(path.join(aside, "src", "moved.txt"), "moved\n");
    yield* fs.writeFileString(path.join(aside, ".env"), "SECRET=1\n");
    // Moving a folder needs write access to the folder itself.
    yield* fs.makeDirectory(path.join(aside, "read-only"));
    yield* fs.chmod(path.join(aside, "read-only"), 0o555);
    const adminDir = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
    yield* fs.writeFileString(path.join(adminDir, "t3-removing"), aside);

    yield* restore.restore(thread);
    const read = (...file: string[]) => fs.readFileString(path.join(...file));
    assert.equal(yield* read(worktreePath, "src", "both.txt"), "new\n");
    assert.equal(yield* read(worktreePath, "src", "moved.txt"), "moved\n");
    assert.equal(yield* read(worktreePath, ".env"), "SECRET=1\n");
    assert.isTrue(yield* fs.exists(path.join(worktreePath, "read-only")));
    assert.equal(yield* read(aside, "src", "both.txt"), "old\n");
    assert.isFalse(yield* fs.exists(path.join(adminDir, "t3-removing")));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not act on a removal that a folder outside the repository names", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
    const aside = `${worktreePath}.removing-abc123`;
    yield* fs.makeDirectory(aside);
    yield* fs.writeFileString(path.join(aside, "theirs.txt"), "theirs\n");
    const forged = path.join(baseDir, "forged", "worktrees", "restore");
    yield* fs.makeDirectory(forged, { recursive: true });
    yield* fs.writeFileString(path.join(forged, "gitdir"), path.join(worktreePath, ".git"));
    yield* fs.writeFileString(path.join(forged, "t3-removing"), aside);
    // Git hides this file on Windows, which refuses to overwrite a hidden one.
    yield* fs.remove(path.join(worktreePath, ".git"));
    yield* fs.writeFileString(path.join(worktreePath, ".git"), `gitdir: ${forged}\n`);

    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(aside, "theirs.txt")));
    assert.isTrue(yield* fs.exists(path.join(forged, "t3-removing")));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves setup pending when a task folder's own folder is recreated", () =>
  Effect.gen(function* () {
    const { fs, path, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const store = yield* TaskFolderStore.TaskFolderStore;
    yield* store.put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: worktreePath,
      projectIsWorktree: true,
      repositories: [],
    });
    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(worktreePath, ".git")));
    assert.equal((yield* restore.pendingSetup(thread))?.worktreePath, worktreePath);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves setup alone when only a plain task folder's repository is recreated", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const api = path.join(worktreePath, "api");
    yield* fs.makeDirectory(worktreePath, { recursive: true });
    yield* store.put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: baseDir,
      anchor: baseDir,
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ repositoryPath: workspaceRoot, worktreePath: api, name: "api" }],
    });
    yield* restore.restore(thread);
    assert.isTrue(yield* fs.exists(path.join(api, ".git")));
    assert.isUndefined(yield* restore.pendingSetup(thread));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("brings removed checkouts back on what they held, not on the thread's branch", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, workspaceRoot, worktreePath, git, restore, thread } = yield* fixture;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const apiRepository = path.join(baseDir, "api");
    const api = path.join(worktreePath, "api");
    yield* git(baseDir, ["clone", "--quiet", workspaceRoot, apiRepository]);
    yield* git(workspaceRoot, ["worktree", "add", "-b", thread.branch, worktreePath]);
    yield* git(apiRepository, ["worktree", "add", "-b", thread.branch, api]);
    yield* fs.writeFileString(path.join(workspaceRoot, ".git", "info", "exclude"), "/api/\n");
    yield* store.put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: workspaceRoot,
      anchor: workspaceRoot,
      projectPath: worktreePath,
      projectIsWorktree: true,
      repositories: [{ repositoryPath: apiRepository, worktreePath: api, name: "api" }],
    });
    const commit = (cwd: string, message: string) =>
      git(cwd, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        message,
      ]).pipe(Effect.andThen(git(cwd, ["rev-parse", "HEAD"])));
    const remove = taskFolders.remove({
      root: worktreePath,
      force: false,
      forget: false,
      resumeBranch: thread.branch,
      projectCommands: "permitted",
    });
    const removeAndRestore = Effect.gen(function* () {
      assert.deepEqual((yield* remove).kept, []);
      return restore.restore(thread);
    });
    const savedIn = (repository: string) => git(repository, ["for-each-ref", "refs/t3/"]);
    const held = (cwd: string) =>
      Effect.all([git(cwd, ["branch", "--show-current"]), git(cwd, ["rev-parse", "HEAD"])]);

    yield* git(worktreePath, ["switch", "--detach"]);
    const detached = yield* commit(worktreePath, "on no branch");
    yield* git(api, ["switch", "-c", "feature/api"]);
    const switched = yield* commit(api, "on another branch");
    // A checkout that stays can move on, so what it held is not kept.
    yield* git(apiRepository, ["worktree", "lock", api]);
    assert.include(
      (yield* remove).kept.map((entry) => entry.path),
      api,
    );
    assert.equal(yield* savedIn(apiRepository), "");
    yield* git(apiRepository, ["worktree", "unlock", api]);
    yield* yield* removeAndRestore;
    assert.deepEqual(yield* held(worktreePath), ["", detached]);
    assert.deepEqual(yield* held(api), ["feature/api", switched]);

    // The commit outlives its branch.
    const restoring = yield* removeAndRestore;
    yield* git(apiRepository, ["branch", "-D", "feature/api"]);
    yield* restoring;
    assert.deepEqual(yield* held(api), ["", switched]);

    // Back on the thread's branch there is nothing to record, and nothing is left behind.
    yield* git(worktreePath, ["switch", thread.branch]);
    yield* git(api, ["switch", thread.branch]);
    yield* yield* removeAndRestore;
    assert.equal((yield* held(worktreePath))[0], thread.branch);
    assert.equal((yield* held(api))[0], thread.branch);
    assert.deepEqual(yield* Effect.all([savedIn(workspaceRoot), savedIn(apiRepository)]), ["", ""]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("names the repository whose worktree could not be recreated", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, git, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const api = path.join(worktreePath, "api");
    yield* fs.makeDirectory(worktreePath, { recursive: true });
    yield* git(workspaceRoot, ["switch", "-c", thread.branch]);
    yield* (yield* TaskFolderStore.TaskFolderStore).put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: baseDir,
      anchor: baseDir,
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ repositoryPath: workspaceRoot, worktreePath: api, name: "api" }],
    });
    const failed = yield* restore.restore(thread).pipe(Effect.flip);
    assert.isTrue(
      failed.message.startsWith(
        `Could not recreate the worktree for branch 'feature/restore' at ${api}. Branch 'feature/restore' is checked out`,
      ),
      failed.message,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("says what stands in a repository's place when it refuses to restore over it", () =>
  Effect.gen(function* () {
    const { fs, path, baseDir, git, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
    const api = path.join(worktreePath, "api");
    yield* fs.makeDirectory(api, { recursive: true });
    yield* git(api, ["init", "-b", "main"]);
    // Tracked by hand: the thread would resume without a found repository replaced by a clone.
    yield* registerProject(workspaceRoot, [{ path: workspaceRoot, name: "api" }]);
    yield* (yield* TaskFolderStore.TaskFolderStore).put({
      root: worktreePath,
      projectId: thread.projectId,
      projectRoot: baseDir,
      anchor: baseDir,
      projectPath: worktreePath,
      projectIsWorktree: false,
      repositories: [{ repositoryPath: workspaceRoot, worktreePath: api, name: "api" }],
    });
    const refused = yield* restore.restore(thread).pipe(Effect.flip);
    assert.equal(
      refused.message,
      `Could not recreate the worktree for branch 'feature/restore' at ${worktreePath}. ${api} holds a checkout that is not a worktree of ${workspaceRoot}. Move it away to restore the thread's worktree.`,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "restart",
  "restart without submodule marker",
  "setup marker write failure",
  "cancel during setup marker write",
] as const)(
  "runs setup once in the retained checkout after a failed post-checkout hook (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { fs, path, git, workspaceRoot, worktreePath, restore, thread } = yield* fixture;
      const hooks = path.join(workspaceRoot, ".git", "hooks");
      const hook = path.join(hooks, "post-checkout");
      if (scenario !== "restart") yield* git(workspaceRoot, ["branch", thread.branch]);
      yield* fs.makeDirectory(hooks, { recursive: true });
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const setupDir = path.join(stateDir, "pending-worktree-setup");
      if (scenario === "setup marker write failure") {
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(setupDir, "block marker creation");
      }
      if (scenario === "cancel during setup marker write") {
        const writing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const recreate = yield* WorktreeRestore.makeRestoreMissingWorktree((checkout) =>
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(restore.markSetupPending(checkout)),
          ),
        );
        const restoring = yield* recreate(thread).pipe(Effect.forkChild());
        yield* Deferred.await(writing);
        const cancelling = yield* Fiber.interrupt(restoring).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(cancelling);
        const stopped = yield* Fiber.await(restoring);
        assert.isTrue(stopped._tag === "Failure" && Cause.hasInterrupts(stopped.cause));
      } else {
        const failed = yield* Effect.flip(restore.restore(thread));
        assert.equal(failed._tag, "WorktreeRecreateError");
      }
      assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), thread.branch);
      if (scenario !== "restart") {
        // Simulate a failed Git admin directory write without relying on Unix permissions.
        const admin = yield* git(worktreePath, ["rev-parse", "--absolute-git-dir"]);
        yield* fs.remove(path.join(admin, "t3-submodules-pending"));
      }

      const notes = path.join(worktreePath, "notes.md");
      yield* fs.writeFileString(notes, "kept in the original checkout");
      const retry = Effect.gen(function* () {
        const service = yield* WorktreeRestore.ThreadWorktreeRestore;
        yield* service.restore(thread);
        assert.equal(yield* fs.readFileString(notes), "kept in the original checkout");
        assert.equal((yield* service.pendingSetup(thread))?.worktreePath, worktreePath);
        const setupFile = path.join(worktreePath, "setup-ready");
        const setup = fs.writeFileString(setupFile, "ready");
        yield* service.runSetupOnce(
          worktreePath,
          setup.pipe(Effect.andThen(service.setupDone(worktreePath))),
          { recreated: false },
        );
        assert.equal(yield* fs.readFileString(setupFile), "ready");
        yield* service.restore(thread);
        assert.isUndefined(yield* service.pendingSetup(thread));
      });
      yield* scenario === "setup marker write failure"
        ? retry
        : retry.pipe(Effect.provide(Layer.fresh(layerRestore)));
    }).pipe(Effect.provide(layerTest)),
);
