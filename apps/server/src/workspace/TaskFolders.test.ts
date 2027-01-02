// @effect-diagnostics nodeBuiltinImport:off - a stalled HTTP remote and a hook FIFO need Node APIs.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHttp from "node:http";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import type * as NodeNet from "node:net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it, vi } from "@effect/vitest";
import {
  EventId,
  type ManagedPolicyDocument,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderInstanceId,
  TaskFolderError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { notingCurrentDirectoryLookup } from "../process/currentDirectoryLookup.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { copyEmptyRepository, fixtureGit, writeGitIdentity } from "../vcs/testing/gitFixtures.ts";
import * as TaskFolders from "./TaskFolders.ts";
import * as TaskFolderStore from "./TaskFolderStore.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import {
  approveLayoutCommands,
  inSh,
  layerTaskFoldersWithGit,
  revokeCreateCommand,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "./TaskFolders.testkit.ts";

const threadId = ThreadId.make("thread:task-folders");
const providerInstanceId = ProviderInstanceId.make("codex");

const makeThread = (
  id: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id,
  projectId: ProjectId.make(`project:${id}`),
  title: `Thread ${id}`,
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const threadCreatedEvent = (
  id: string,
  thread: OrchestrationV2AppThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "thread.created",
  threadId: thread.id,
  providerInstanceId,
  occurredAt: thread.createdAt,
  payload: thread,
});

const layerFor = (state: TaskFoldersTestState, policy?: ManagedPolicyDocument) =>
  layerTaskFoldersWithGit(state, policy).pipe(
    Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    Layer.provideMerge(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-folders-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

const fixture = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-folders-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    fixtureGit(git, "task-folders-test")(cwd, args).pipe(
      Effect.map((result) => result.stdout.trim()),
    );
  const repository = Effect.fnUntraced(function* (relative: string) {
    const folder = path.join(tmp, relative);
    yield* fileSystem.makeDirectory(folder, { recursive: true });
    copyEmptyRepository(folder);
    yield* fileSystem.writeFileString(path.join(folder, "README.md"), `${relative}\n`);
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
    return folder;
  });
  const isLink = (target: string) =>
    fileSystem.readLink(target).pipe(Effect.option, Effect.map(Option.isSome));
  const worktreeCount = (folder: string) =>
    run(folder, "worktree", "list", "--porcelain").pipe(
      Effect.map((listed) => listed.split("\n").filter((line) => line.startsWith("worktree "))),
      Effect.map((worktrees) => worktrees.length),
    );
  return { fileSystem, path, tmp, run, repository, isLink, worktreeCount };
});

const tracked = (...folders: ReadonlyArray<string>): ReadonlyArray<ProjectTrackedFolder> =>
  folders.map((folder) => ({ path: folder, name: folder.split(/[\\/]/).at(-1)! }));

const create = Effect.fnUntraced(function* (
  branch: string,
  repositories?: ReadonlyArray<{ readonly path: string }>,
  baseBranch?: string,
  startFromOrigin = false,
) {
  const taskFolders = yield* TaskFolders.TaskFolders;
  const plan = yield* taskFolders.plan({ projectId, repositories });
  assert.isNotNull(plan);
  return yield* taskFolders.create({
    plan: plan!,
    branch,
    projectStart: { refName: "main", baseRefName: "main" },
    baseBranch,
    startFromOrigin,
    projectCommands: "permitted",
  });
});

const withState = <A, E>(
  test: (
    state: TaskFoldersTestState,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>> | Scope.Scope>,
  policy?: ManagedPolicyDocument,
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  return test(state).pipe(Effect.provide(layerFor(state, policy)), Effect.scoped);
};

it.live("lays a plain wrapper out as links around its repositories' worktrees", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/services/api");
      const web = yield* repository("shop/web");
      const unpicked = yield* repository("shop/unpicked");
      yield* fileSystem.makeDirectory(path.join(shop, "notes"));
      yield* fileSystem.makeDirectory(path.join(shop, ".git-not"));
      yield* fileSystem.writeFileString(path.join(shop, "AGENTS.md"), "root rules\n");
      yield* fileSystem.writeFileString(path.join(shop, "services", "README.md"), "services\n");
      const unborn = path.join(shop, "unborn");
      yield* fileSystem.makeDirectory(unborn);
      yield* run(unborn, "init", "-b", "main");
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web, unpicked, unborn, path.join(shop, "notes"));

      const { taskFolder, branch } = yield* create("feature", [
        { path: api },
        { path: web },
        { path: unborn },
      ]);
      const root = taskFolder.root;

      assert.equal(branch, "feature");
      assert.deepEqual(
        { ...taskFolder, repositories: taskFolder.repositories.toSorted(byName) },
        {
          root,
          projectId,
          projectRoot: shop,
          anchor: shop,
          projectPath: root,
          projectIsWorktree: false,
          repositories: [
            {
              repositoryPath: api,
              worktreePath: path.join(root, "services", "api"),
              name: "api",
            },
            { repositoryPath: web, worktreePath: path.join(root, "web"), name: "web" },
          ],
        },
      );
      // Shared with the original, never copied.
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "AGENTS.md")),
        path.join(shop, "AGENTS.md"),
      );
      assert.isTrue(yield* isLink(path.join(root, "notes")));
      // The folder leading to a repository is real, and still shows what else it holds.
      assert.isFalse(yield* isLink(path.join(root, "services")));
      assert.isTrue(yield* isLink(path.join(root, "services", "README.md")));
      // A tracked repository that was not chosen is absent: a link would be the original checkout.
      assert.isFalse(yield* fileSystem.exists(path.join(root, "unpicked")));
      // So is a chosen one with no commit yet, which has nothing to branch from.
      assert.isFalse(yield* fileSystem.exists(path.join(root, "unborn")));
      assert.isFalse(yield* fileSystem.exists(path.join(root, ".git")));
      for (const worktree of [path.join(root, "services", "api"), path.join(root, "web")]) {
        assert.equal(yield* run(worktree, "symbolic-ref", "--short", "HEAD"), "feature");
      }
      const taskFolders = yield* TaskFolders.TaskFolders;
      assert.deepEqual(yield* taskFolders.find(path.join(root, "web", "src")), taskFolder);
      // Links and the checkouts, which Git answers for, are nothing the folder alone holds.
      yield* fileSystem.writeFileString(path.join(root, "web", "draft.md"), "mine\n");
      assert.deepEqual(yield* taskFolders.describe(root), {
        taskFolder,
        projectHasOwnFiles: false,
      });
      yield* fileSystem.remove(path.join(root, "web", "draft.md"));

      // A file of the thread's own keeps the folder, and a folder that stays keeps its links.
      yield* fileSystem.writeFileString(path.join(root, "draft.md"), "mine\n");
      assert.isTrue((yield* taskFolders.describe(root)).projectHasOwnFiles);
      yield* taskFolders.remove({ root, force: false, forget: true, projectCommands: "permitted" });
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "AGENTS.md")),
        path.join(shop, "AGENTS.md"),
      );
    }),
  ),
);

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

it.live("treats a plain wrapper with a partial .git directory as a plain wrapper", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const a = yield* repository("shop/a");
      const b = yield* repository("shop/b");
      // Some tools leave only `.git/info/exclude` behind; Git does not see a repository here.
      yield* fileSystem.makeDirectory(path.join(shop, ".git", "info"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(shop, ".git", "info", "exclude"),
        "# tool-managed exclusions\n",
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(a, b);

      const taskFolders = yield* TaskFolders.TaskFolders;
      const plan = yield* taskFolders.plan({ projectId });
      assert.isFalse(plan?.projectIsRepository);

      const { taskFolder } = yield* create("feature");
      assert.isFalse(taskFolder.projectIsWorktree);
      assert.deepEqual(taskFolder.repositories.map((repository) => repository.name).toSorted(), [
        "a",
        "b",
      ]);
    }),
  ),
);

it.live("keeps a Git project and its sibling repository side by side", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository, worktreeCount } = yield* fixture;
      const ctx = yield* repository("x/ctx");
      const app = yield* repository("x/app");
      // A submodule comes with its repository's worktree, however that repository sets it up.
      const lib = yield* repository("x/app/vendor/lib");
      yield* fileSystem.writeFileString(
        path.join(app, ".gitmodules"),
        '[submodule "lib"]\n\tpath = vendor/lib\n',
      );
      state.workspaceRoot = ctx;
      state.trackedFolders = tracked(app, lib);

      // Named by a client that cannot tell it apart, the submodule is left to its repository.
      const { taskFolder } = yield* create("feature", [{ path: app }, { path: lib }]);

      assert.equal(taskFolder.anchor, path.dirname(ctx));
      assert.equal(taskFolder.projectPath, path.join(taskFolder.root, "ctx"));
      assert.isTrue(taskFolder.projectIsWorktree);
      assert.deepEqual(taskFolder.repositories, [
        { repositoryPath: app, worktreePath: path.join(taskFolder.root, "app"), name: "app" },
      ]);
      // `../app` from the thread's folder is the thread's own checkout of it.
      assert.equal(
        yield* run(
          path.join(taskFolder.projectPath, "..", "app"),
          "symbolic-ref",
          "--short",
          "HEAD",
        ),
        "feature",
      );
      assert.equal(
        yield* run(taskFolder.projectPath, "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* worktreeCount(ctx), 2);
      assert.equal(yield* worktreeCount(lib), 1);

      // Removing the project checkout would also remove an archived thread's sibling checkout.
      const taskFolders = yield* TaskFolders.TaskFolders;
      const { root } = taskFolder;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const worktreePath = path.join(root, "app", "src");
      yield* fileSystem.makeDirectory(worktreePath);
      yield* projections.apply(
        threadCreatedEvent("sibling", makeThread(threadId, now, { worktreePath, archivedAt: now })),
      );
      const removal = yield* taskFolders
        .removeWorktree({
          cwd: ctx,
          path: taskFolder.projectPath,
          force: true,
          projectCommands: "permitted",
        })
        .pipe(Effect.exit);
      assert.isTrue(yield* fileSystem.exists(worktreePath));
      assert.include((yield* Effect.flip(removal)).message, "still used by a thread");
      assert.isTrue(yield* fileSystem.exists(taskFolder.projectPath));

      // A file the thread left beside its checkouts keeps the folder, and the record of it.
      yield* fileSystem.writeFileString(path.join(root, "notes.md"), "mine\n");
      const first = yield* taskFolders.remove({
        root,
        force: false,
        forget: true,
        projectCommands: "permitted",
      });
      assert.deepEqual(
        first.kept.map((entry) => entry.path),
        [root],
      );
      assert.isNotNull(yield* taskFolders.find(root));
      const second = yield* taskFolders.remove({
        root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });
      assert.deepEqual(second.kept, []);
      assert.isFalse(yield* fileSystem.exists(root));
      assert.isNull(yield* taskFolders.find(root));
    }),
  ),
);

it.effect("finds a thread's task folder while the writer connection is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-task-folder-reader-",
    });
    const root = path.join(directory, "task");
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* TaskFolderStore.TaskFolderStore;
      yield* store.put({
        root,
        projectId,
        projectRoot: directory,
        anchor: directory,
        projectPath: root,
        projectIsWorktree: false,
        repositories: [],
      });
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* sql
        .withTransaction(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const found = yield* store.findContaining(path.join(root, "src"));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.equal(found?.root, root);
    }).pipe(
      Effect.provide(
        TaskFolderStore.layer.pipe(
          Layer.provideMerge(
            SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite")),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { projectIsRepository: false, laysOutFolder: false, refused: true },
  { projectIsRepository: true, laysOutFolder: false, refused: false },
  { projectIsRepository: false, laysOutFolder: true, refused: false },
])(
  "refuses a plan with none of nine repositories only when nothing else makes a checkout (repository: $projectIsRepository, layout: $laysOutFolder)",
  ({ projectIsRepository, laysOutFolder, refused }) =>
    Effect.gen(function* () {
      const result = yield* TaskFolders.requireSomeRepository({
        projectId,
        projectRoot: "/work/shop",
        projectIsRepository,
        anchor: "/work/shop",
        repositories: [],
        trackedRepositories: Array.from({ length: 9 }, (_, index) => `/work/shop/r${index}`),
        laysOutFolder,
      }).pipe(Effect.exit);
      // A repository's task folder holds the project's own worktree; a layout makes its own.
      assert.equal(Exit.isFailure(result), refused);
    }),
);

it.effect("finds no common folder for two Windows drives instead of climbing forever", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    assert.equal(
      TaskFolders.commonAncestor(path, ["C:\\work\\shop", "C:\\work\\libs\\api"]),
      "C:\\work",
    );
    assert.isNull(TaskFolders.commonAncestor(path, ["C:\\work\\shop", "D:\\api"]));
    // A repository on another drive is left out of the layout, not in the way of the rest.
    assert.deepEqual(
      TaskFolders.layoutAnchor(path, "C:\\work\\shop", ["D:\\api", "C:\\work\\libs\\api"]),
      { anchor: "C:\\work", unreachable: ["D:\\api"] },
    );
  }).pipe(Effect.provide(NodePath.layerWin32)),
);

it.live.each([{ projectIsRepository: false }, { projectIsRepository: true }])(
  "gives two creations on one branch a folder each, project is a repository=$projectIsRepository",
  ({ projectIsRepository }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        const shop = projectIsRepository ? yield* repository("shop") : path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api);

        // Git gives the branch to one of them; the other's rollback must leave that one's folder.
        const exits = yield* Effect.all(
          [Effect.exit(create("feature")), Effect.exit(create("feature"))],
          {
            concurrency: 2,
          },
        );

        const created = exits.flatMap((exit) =>
          Exit.isSuccess(exit) ? [exit.value.taskFolder] : [],
        );
        assert.isAtLeast(created.length, 1);
        assert.equal(new Set(created.map((taskFolder) => taskFolder.root)).size, created.length);
        for (const taskFolder of created) {
          assert.isTrue(yield* fileSystem.exists(path.join(taskFolder.root, "api", "README.md")));
        }
      }),
    ),
);

it.live.each([{ projectIsRepository: true }, { projectIsRepository: false }])(
  "answers an existing thread's worktree request with a task folder, project is a repository=$projectIsRepository",
  ({ projectIsRepository }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { path, tmp, run, repository } = yield* fixture;
        const shop = projectIsRepository ? yield* repository("shop") : path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        const web = yield* repository("web");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api, web);
        const taskFolders = yield* TaskFolders.TaskFolders;
        const request = { cwd: shop, refName: "main", newRefName: "feature", path: null };

        const created = yield* taskFolders.createForProjectFolder(request, {
          projectCommands: "permitted",
        });

        const taskFolder = yield* taskFolders.find(created!.worktree.path);
        assert.deepEqual(created, {
          worktree: { path: taskFolder!.projectPath, refName: "feature" },
        });
        assert.equal(taskFolder!.projectIsWorktree, projectIsRepository);
        assert.sameMembers(
          taskFolder!.repositories.map((entry) => entry.repositoryPath),
          [api, web],
        );
        for (const worktree of [
          ...(projectIsRepository ? [taskFolder!.projectPath] : []),
          ...taskFolder!.repositories.map((entry) => entry.worktreePath),
        ]) {
          assert.equal(yield* run(worktree, "symbolic-ref", "--short", "HEAD"), "feature");
        }
        // A chosen path, an existing branch and a folder that is no project stay single worktrees.
        for (const single of [
          { ...request, path: path.join(tmp, "elsewhere") },
          { cwd: shop, refName: "main", path: null },
          { ...request, cwd: web },
        ]) {
          assert.isNull(
            yield* taskFolders.createForProjectFolder(single, { projectCommands: "permitted" }),
          );
        }
      }),
    ),
);

it.live("puts a clone the project ignores inside the project's worktree", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "vendor/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore vendor");
      const lib = yield* repository("p/vendor/lib");
      state.workspaceRoot = project;
      state.trackedFolders = tracked(lib);

      const { taskFolder } = yield* create("feature");

      assert.equal(taskFolder.projectPath, taskFolder.root);
      assert.equal(
        taskFolder.repositories[0]?.worktreePath,
        path.join(taskFolder.root, "vendor", "lib"),
      );
      assert.equal(
        yield* run(path.join(taskFolder.root, "vendor", "lib"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* run(taskFolder.root, "status", "--porcelain"), "");
    }),
  ),
);

it.live("creates the task folder when the project's checkout hook already linked a clone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "vendor/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore vendor");
      const lib = yield* repository("p/vendor/lib");
      // Like many projects with vendored clones, a new worktree links them back to the checkout.
      const hooks = path.join(tmp, "hooks");
      yield* fileSystem.makeDirectory(hooks);
      yield* fileSystem.writeFileString(
        path.join(hooks, "post-checkout"),
        `#!/bin/sh\nmkdir -p vendor && ln -s "${lib}" vendor/lib\n`,
        { mode: 0o755 },
      );
      yield* run(project, "config", "core.hooksPath", hooks);
      state.workspaceRoot = project;
      state.trackedFolders = tracked(lib);

      const created = yield* create("feature").pipe(Effect.exit);

      assert.isTrue(Exit.isSuccess(created), String(Exit.isFailure(created) && created.cause));
    }),
  ),
);

it.live("leaves a hook's link to an empty folder alone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "vendor/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore vendor");
      const lib = yield* repository("p/vendor/lib");
      const target = path.join(tmp, "empty");
      yield* fileSystem.makeDirectory(target);
      const hooks = path.join(tmp, "hooks");
      yield* fileSystem.makeDirectory(hooks);
      yield* fileSystem.writeFileString(
        path.join(hooks, "post-checkout"),
        `#!/bin/sh\nmkdir -p vendor && ln -s "${target}" vendor/lib\n`,
        { mode: 0o755 },
      );
      yield* run(project, "config", "core.hooksPath", hooks);
      state.workspaceRoot = project;
      state.trackedFolders = tracked(lib);

      const created = yield* create("feature").pipe(Effect.exit);

      assert.isTrue(Exit.isSuccess(created), String(Exit.isFailure(created) && created.cause));
      assert.deepStrictEqual(yield* fileSystem.readDirectory(target), []);
    }),
  ),
);

it.live("treats a project folder inside a larger repository as plain", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, repository, worktreeCount } = yield* fixture;
      const big = yield* repository("big");
      const pkg = path.join(big, "pkg");
      const tool = yield* repository("big/pkg/tool");
      yield* fileSystem.writeFileString(path.join(pkg, "notes.md"), "notes\n");
      state.workspaceRoot = pkg;
      state.trackedFolders = tracked(tool);

      const { taskFolder } = yield* create("feature");

      assert.isFalse(taskFolder.projectIsWorktree);
      assert.equal(taskFolder.projectPath, taskFolder.root);
      assert.isFalse(yield* fileSystem.exists(path.join(taskFolder.root, ".git")));
      assert.equal(
        yield* fileSystem.readLink(path.join(taskFolder.root, "notes.md")),
        path.join(pkg, "notes.md"),
      );
      // The parent repository is never checked out.
      assert.equal(yield* worktreeCount(big), 1);
      assert.equal(yield* worktreeCount(tool), 2);
    }),
  ),
);

// Elsewhere `//tmp/x` opens `/tmp/x` while reading as a share, so a real link can stand in for one.
it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "finds no layout command in a t3.json that links onto another share",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp } = yield* fixture;
        const shop = path.join(tmp, "shop");
        yield* fileSystem.makeDirectory(shop);
        yield* fileSystem.writeFileString(
          path.join(tmp, "t3.json"),
          JSON.stringify({ worktreeLayout: { create: "true" } }),
        );
        yield* fileSystem.symlink(`/${tmp}/t3.json`, path.join(shop, "t3.json"));
        state.workspaceRoot = shop;
        const declared = (yield* TaskFolders.TaskFolders)
          .layoutCommands(projectId)
          .pipe(Effect.map(({ commands }) => commands.map(({ kind }) => kind)));

        assert.deepEqual(yield* declared, ["create"]);
        assert.deepEqual(
          yield* declared.pipe(Effect.provideService(HostProcess.Platform, "win32")),
          [],
        );
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "treats a repository entry that links onto another share as absent, but never deletes by it",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository, run } = yield* fixture;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        const web = yield* repository("shop/web");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api, web);
        const toShare = Effect.fnUntraced(function* (folder: string, name: string) {
          const moved = path.join(tmp, `away-${path.basename(folder)}-${name}`);
          yield* fileSystem.rename(path.join(folder, name), moved);
          yield* fileSystem.symlink(`/${moved}`, path.join(folder, name));
        });
        const onWindows = Effect.provideService(HostProcess.Platform, "win32" as const);
        const { taskFolder } = yield* create("feature");
        const taskFolders = yield* TaskFolders.TaskFolders;
        const checkout = path.join(taskFolder.root, "api");

        // Nothing but a link is in it, so only that entry says it may be a checkout.
        const extra = path.join(taskFolder.root, "extra");
        yield* fileSystem.makeDirectory(path.join(tmp, "extra-git"));
        yield* fileSystem.writeFileString(path.join(tmp, "extra-git", "HEAD"), "");
        yield* fileSystem.makeDirectory(extra);
        yield* fileSystem.symlink(`/${tmp}/extra-git`, path.join(extra, ".git"));
        assert.isTrue(
          (yield* taskFolders.describe(taskFolder.root).pipe(onWindows)).projectHasOwnFiles,
        );
        yield* taskFolders
          .remove({
            root: taskFolder.root,
            force: false,
            forget: true,
            keepLocalWork: true,
            projectCommands: "permitted",
          })
          .pipe(onWindows);
        assert.isTrue(yield* fileSystem.exists(path.join(extra, ".git")));
        assert.isTrue(yield* fileSystem.exists(checkout));

        // Restoring must not check out over it either.
        yield* toShare(checkout, ".git");
        const refused = yield* taskFolders
          .restore({
            taskFolder,
            branch: "feature",
            projectCommands: "permitted",
            recreate: () => Effect.die("the checkout is still there"),
          })
          .pipe(onWindows, Effect.flip);
        assert.include(refused.detail, "Move it away");

        yield* toShare(web, ".git");
        const plan = yield* taskFolders.plan({ projectId }).pipe(onWindows);
        assert.deepEqual(plan?.trackedRepositories, [api]);
        assert.equal(yield* run(web, "rev-parse", "--is-inside-work-tree"), "true");
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "leaves an entry that links onto another share out of a thread's folder",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository, isLink } = yield* fixture;
        const shop = path.join(tmp, "shop");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(yield* repository("shop/api"));
        yield* fileSystem.makeDirectory(path.join(shop, "notes"));
        yield* fileSystem.makeDirectory(path.join(tmp, "away"));
        yield* fileSystem.symlink("notes", path.join(shop, "local"));
        yield* fileSystem.symlink(`/${tmp}/away`, path.join(shop, "brand"));

        const { taskFolder } = yield* create("feature").pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        );

        assert.deepEqual((yield* fileSystem.readDirectory(taskFolder.root)).toSorted(), [
          "api",
          "local",
          "notes",
        ]);
        assert.isTrue(yield* isLink(path.join(taskFolder.root, "local")));
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "restores no checkout that leaves the worktrees directory for another share",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        state.workspaceRoot = path.join(tmp, "shop");
        state.trackedFolders = tracked(yield* repository("shop/api"));
        const { taskFolder } = yield* create("feature");
        const checkout = path.join(taskFolder.root, "api");
        const share = path.join(tmp, "share");
        yield* fileSystem.makeDirectory(share);
        const restore = (yield* TaskFolders.TaskFolders)
          .restore({
            taskFolder,
            branch: "feature",
            projectCommands: "permitted",
            recreate: () => Effect.die("nothing is recreated"),
          })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));
        // A thread's folder kept outside the worktrees directory is where its owner chose.
        const elsewhere = path.join(tmp, "elsewhere");
        yield* fileSystem.symlink(`/${share}`, elsewhere);
        const recreated: Array<string> = [];
        yield* (yield* TaskFolders.TaskFolders)
          .restore({
            taskFolder: {
              ...taskFolder,
              root: elsewhere,
              projectPath: elsewhere,
              repositories: taskFolder.repositories.map((entry) => ({
                ...entry,
                worktreePath: path.join(elsewhere, "api"),
              })),
            },
            branch: "feature",
            projectCommands: "permitted",
            recreate: ({ worktreePath }) => Effect.sync(() => void recreated.push(worktreePath)),
          })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));
        assert.deepEqual(recreated, [path.join(elsewhere, "api")]);
        for (const link of [checkout, taskFolder.root]) {
          yield* fileSystem.remove(link, { recursive: true });
          yield* fileSystem.symlink(`/${share}`, link);
          const refused = yield* Effect.flip(restore);
          assert.include(refused.detail, "may lead onto another network share");
          assert.deepEqual(yield* fileSystem.readDirectory(share), []);
        }
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "does not open a Git directory a checkout names on another share",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        state.workspaceRoot = path.join(tmp, "shop");
        state.trackedFolders = tracked(yield* repository("shop/api"));
        const { taskFolder } = yield* create("feature");
        const checkout = path.join(taskFolder.root, "api");
        const linked = path.join(tmp, "linked");
        const pointer = yield* fileSystem.readFileString(path.join(checkout, ".git"));
        const gitDir = pointer.replace(/^gitdir:/, "").trim();
        yield* fileSystem.symlink(`/${path.dirname(gitDir)}`, linked);
        const restore = (yield* TaskFolders.TaskFolders).restore({
          taskFolder,
          branch: "feature",
          projectCommands: "permitted",
          recreate: () => Effect.die("an existing checkout is never recreated"),
        });
        yield* fileSystem.writeFileString(
          path.join(checkout, ".git"),
          `gitdir: ${path.join(linked, path.basename(gitDir))}\n`,
        );

        yield* restore;
        const refused = yield* Effect.flip(
          restore.pipe(Effect.provideService(HostProcess.Platform, "win32")),
        );
        assert.include(refused.detail, "is not a worktree of");
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "restores a repository whose own .git links onto another share",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        state.workspaceRoot = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        state.trackedFolders = tracked(api);
        const { taskFolder } = yield* create("feature");
        const checkout = path.join(taskFolder.root, "api");
        yield* fileSystem.rename(path.join(api, ".git"), path.join(tmp, "api-git"));
        yield* fileSystem.symlink(`/${tmp}/api-git`, path.join(api, ".git"));
        const recreated: Array<string> = [];
        const restore = (yield* TaskFolders.TaskFolders)
          .restore({
            taskFolder,
            branch: "feature",
            projectCommands: "permitted",
            recreate: ({ worktreePath }) => Effect.sync(() => void recreated.push(worktreePath)),
          })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));

        yield* restore;
        assert.deepEqual(recreated, []);

        yield* removeOnceReleased(checkout);
        yield* restore;
        assert.deepEqual(recreated, [checkout]);
      }),
    ),
);

for (const kind of ["link", "gitfile", "commondir"]) {
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    `follows no .git of a repository it only found onto another share (${kind})`,
    () =>
      withState((state) =>
        Effect.gen(function* () {
          const { fileSystem, path, tmp, repository } = yield* fixture;
          state.workspaceRoot = path.join(tmp, "shop");
          const api = yield* repository("shop/api");
          state.trackedFolders = tracked(api);
          const { taskFolder } = yield* create("feature");
          const moved = path.join(tmp, "api-git");
          const linked = path.join(tmp, "linked");
          const local = path.join(tmp, "local-git");
          yield* fileSystem.rename(path.join(api, ".git"), moved);
          yield* fileSystem.symlink(`/${moved}`, linked);
          if (kind === "link") {
            yield* fileSystem.symlink(`/${moved}`, path.join(api, ".git"));
          } else {
            const gitDir = kind === "gitfile" ? linked : local;
            yield* fileSystem.writeFileString(path.join(api, ".git"), `gitdir: ${gitDir}\n`);
            yield* fileSystem.makeDirectory(local);
            yield* fileSystem.writeFileString(path.join(local, "commondir"), `${linked}\n`);
            // Reading this file already opens the share, even where it leads back.
            yield* fileSystem.writeFileString(path.join(moved, "commondir"), `${local}\n`);
          }
          const restore = (yield* TaskFolders.TaskFolders)
            .restore({
              taskFolder,
              branch: "feature",
              projectCommands: "permitted",
              recreate: () => Effect.void,
            })
            .pipe(Effect.provideService(HostProcess.Platform, "win32"));
          state.trackedFolders = tracked(api).map((folder) => ({ ...folder, discovered: true }));
          const refused = yield* Effect.flip(restore);
          assert.include(refused.detail, `${path.join(api, ".git")} may lead onto another`);
          yield* removeOnceReleased(path.join(taskFolder.root, "api"));
          state.trackedFolders = tracked(api);
          yield* restore;
        }),
      ),
  );
}

for (const [shape, before] of [
  ["below its first line", "x\ngitdir: "],
  ["on the line after the mark", "gitdir:\n"],
] as const) {
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    `opens no Git directory a .git file names ${shape}`,
    () =>
      withState((state) =>
        Effect.gen(function* () {
          const { fileSystem, path, tmp, repository } = yield* fixture;
          state.workspaceRoot = path.join(tmp, "shop");
          const api = yield* repository("shop/api");
          state.trackedFolders = tracked(api);
          const { taskFolder } = yield* create("feature");
          const moved = path.join(tmp, "api-git");
          yield* fileSystem.rename(path.join(api, ".git"), moved);
          yield* fileSystem.symlink(`/${moved}`, path.join(tmp, "linked"));
          const point = (contents: string) =>
            fileSystem.writeFileString(path.join(api, ".git"), contents);
          const checkout = path.join(taskFolder.root, "api");
          yield* fileSystem.writeFileString(
            path.join(checkout, ".git"),
            `gitdir: ${path.join(moved, "worktrees", "api")}\n`,
          );
          const restore = (yield* TaskFolders.TaskFolders)
            .restore({
              taskFolder,
              branch: "feature",
              projectCommands: "permitted",
              recreate: () => Effect.void,
            })
            .pipe(Effect.provideService(HostProcess.Platform, "win32"));
          state.trackedFolders = tracked(api).map((folder) => ({ ...folder, discovered: true }));
          yield* point(`gitdir: ${moved}\n`);
          yield* restore;
          // Followed, the same directory would answer for the checkout.
          yield* point(`${before}${path.join(tmp, "linked")}\n`);
          const refused = yield* Effect.flip(restore);
          assert.include(refused.detail, "is not a worktree of");
        }),
      ),
  );
}

for (const kind of ["gitfile", "commondir", "commondir link"]) {
  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    `plans no worktree for a repository it only found whose .git leads onto another share (${kind})`,
    () =>
      withState((state) =>
        Effect.gen(function* () {
          const { fileSystem, path, tmp, repository } = yield* fixture;
          state.workspaceRoot = path.join(tmp, "shop");
          const api = yield* repository("shop/api");
          const web = yield* repository("shop/web");
          const moved = path.join(tmp, "api-git");
          const linked = path.join(tmp, "linked");
          const local = kind === "commondir" ? path.join(api, ".git") : path.join(tmp, "local-git");
          yield* fileSystem.rename(path.join(api, ".git"), moved);
          yield* fileSystem.symlink(`/${moved}`, linked);
          for (const name of ["objects", "refs"]) {
            yield* fileSystem.makeDirectory(path.join(local, name), { recursive: true });
          }
          yield* fileSystem.writeFileString(path.join(local, "HEAD"), "ref: refs/heads/main\n");
          if (kind === "commondir link") {
            yield* fileSystem.writeFileString(path.join(tmp, "common"), `${moved}\n`);
            yield* fileSystem.symlink(`/${tmp}/common`, path.join(local, "commondir"));
          } else {
            yield* fileSystem.writeFileString(path.join(local, "commondir"), `${linked}\n`);
          }
          if (kind !== "commondir") {
            yield* fileSystem.writeFileString(
              path.join(api, ".git"),
              `gitdir: ${kind === "gitfile" ? linked : local}\n`,
            );
          }
          const taskFolders = yield* TaskFolders.TaskFolders;
          const planned = (input: {
            readonly platform?: NodeJS.Platform;
            readonly repositories?: ReadonlyArray<{ readonly path: string }>;
            readonly discoveredOptional?: boolean;
          }) =>
            taskFolders
              .plan({
                projectId,
                repositories: input.repositories,
                discoveredOptional: input.discoveredOptional,
              })
              .pipe(
                Effect.map((plan) => ({
                  repositories: plan?.repositories.map((folder) => folder.path).toSorted(),
                  tracked: plan?.trackedRepositories.toSorted(),
                })),
                Effect.provideService(HostProcess.Platform, input.platform ?? "win32"),
              );
          const both = { repositories: [api, web], tracked: [api, web] };
          const without = { repositories: [web], tracked: [web] };
          const named = [{ path: api }, { path: web }];

          // Added by hand, its share is the user's choice.
          state.trackedFolders = tracked(api, web);
          assert.deepEqual(yield* planned({}), both);
          state.trackedFolders = tracked(api, web).map((folder) => ({
            ...folder,
            discovered: true,
          }));
          // Elsewhere the scan reads the link, and leaves another repository's worktree out.
          if (kind !== "commondir link") {
            assert.deepEqual(yield* planned({ platform: "linux" }), both);
          }
          assert.deepEqual(yield* planned({}), without);
          const refused = yield* Effect.flip(planned({ repositories: named }));
          if (kind === "gitfile") {
            // The scan of the project already leaves this one out.
            assert.include(refused.detail, "is not a tracked folder");
            return;
          }
          assert.include(refused.detail, `${path.join(api, ".git")} may lead onto another`);
          assert.deepEqual(
            yield* planned({ repositories: named, discoveredOptional: true }),
            without,
          );
        }),
      ),
  );
}

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "reads .gitmodules of a repository it cannot look into, but not through a link to a share",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        state.workspaceRoot = path.join(tmp, "work");
        const shop = yield* repository("work/shop");
        const lib = yield* repository("work/shop/vendor/lib");
        state.trackedFolders = tracked(shop, lib);
        const modules = path.join(shop, ".gitmodules");
        yield* fileSystem.writeFileString(modules, '[submodule "lib"]\n\tpath = vendor/lib\n');
        const repositories = Effect.gen(function* () {
          const plan = yield* (yield* TaskFolders.TaskFolders).plan({ projectId });
          return plan?.trackedRepositories ?? [];
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        assert.deepEqual(yield* repositories, [shop]);

        const git = path.join(shop, ".git");
        yield* fileSystem.rename(git, path.join(tmp, "shop-git"));
        yield* fileSystem.symlink(`/${tmp}/shop-git`, git);
        assert.deepEqual(yield* repositories, []);

        yield* fileSystem.rename(modules, path.join(tmp, "shop-modules"));
        yield* fileSystem.symlink(`/${tmp}/shop-modules`, modules);
        assert.deepEqual(yield* repositories, [lib]);
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "never unlinks the .git of a folder it cannot look into",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        state.workspaceRoot = yield* repository("shop");
        state.trackedFolders = tracked(yield* repository("api"));
        const { taskFolder } = yield* create("feature");
        const link = path.join(taskFolder.root, "extra", ".git");
        yield* fileSystem.makeDirectory(path.dirname(link));
        yield* fileSystem.makeDirectory(path.join(tmp, "extra-git"));
        yield* fileSystem.writeFileString(path.join(tmp, "extra-git", "HEAD"), "");
        yield* fileSystem.symlink(`/${tmp}/extra-git`, link);

        // Without `keepLocalWork`, nothing looks at the rest of the folder before the unlinking.
        const { kept } = yield* (yield* TaskFolders.TaskFolders)
          .remove({
            root: taskFolder.root,
            force: false,
            forget: true,
            projectCommands: "permitted",
          })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));

        assert.isTrue(yield* fileSystem.exists(link));
        assert.deepEqual(
          kept.map((entry) => entry.path),
          [taskFolder.root],
        );
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps a checkout whose submodule cannot be looked at",
  () =>
    withState(() =>
      Effect.gen(function* () {
        const { fileSystem, path, run, repository, tmp } = yield* fixture;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const lib = yield* repository("lib");
        const shop = yield* repository("shop");
        yield* run(shop, "-c", "protocol.file.allow=always", "submodule", "add", lib, "vendor/lib");
        yield* run(shop, "commit", "-m", "submodule");
        const worktreePath = path.join(tmp, "checkout");
        yield* run(shop, "worktree", "add", "-q", "-b", "feature/new", worktreePath);
        yield* run(path.join(worktreePath, "vendor"), "clone", "-q", lib, "lib");
        const away = path.join(tmp, "away");
        yield* fileSystem.rename(path.join(worktreePath, "vendor/lib/.git"), away);
        yield* fileSystem.symlink(`/${away}`, path.join(worktreePath, "vendor/lib/.git"));

        const work = yield* taskFolders
          .checkoutWork({ repositoryPath: shop, worktreePath }, undefined)
          .pipe(Effect.provideService(HostProcess.Platform, "win32"));

        assert.include(work ?? "", "could not be checked (vendor/lib)");
      }),
    ),
);

it.live("adopts the checkouts a project's own layout command makes, and runs its teardown", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      // The project checks `api` out itself, copies its build cache and leaves `web` out.
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            // A plain project's folder is no worktree, even when the command leaves a `.git` there.
            create: inSh(
              'mkdir -p "$T3_WORKTREE_PROJECT_PATH/cache" && git init -q "$T3_WORKTREE_PROJECT_PATH" && printf %s "$T3_WORKTREE_REPOSITORIES" > "$T3_WORKTREE_PROJECT_PATH/chosen" && printf %s "$NoDefaultCurrentDirectoryInExePath" > "$T3_WORKTREE_PROJECT_PATH/cache/lookup" && git -C "$T3_PROJECT_ROOT/api" worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH/api" "$T3_WORKTREE_BASE"',
            ),
            // Cleanup never deletes files that exist only here, so the teardown clears its own.
            remove: inSh(
              'touch "$T3_PROJECT_ROOT/torn-down" && rm -rf "$T3_WORKTREE_PROJECT_PATH/cache" "$T3_WORKTREE_PROJECT_PATH/chosen" "$T3_WORKTREE_PROJECT_PATH/.git"',
            ),
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web);
      yield* approveLayoutCommands;
      // Choosing no repository still leaves the layout its checkouts to make.
      const unchosen = yield* (yield* TaskFolders.TaskFolders).plan({
        projectId,
        repositories: [],
      });
      assert.isTrue(unchosen?.laysOutFolder);
      yield* TaskFolders.requireSomeRepository(unchosen);

      vi.stubEnv("NoDefaultCurrentDirectoryInExePath", undefined);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      yield* Effect.promise(() =>
        notingCurrentDirectoryLookup(async () => {
          process.env.NoDefaultCurrentDirectoryInExePath = "1";
        }),
      );
      const { taskFolder } = yield* create("feature", undefined, "main");

      assert.equal(
        yield* fileSystem.readFileString(path.join(taskFolder.root, "cache", "lookup")),
        "",
      );
      assert.isFalse(taskFolder.projectIsWorktree);
      assert.deepEqual(taskFolder.repositories, [
        { repositoryPath: api, worktreePath: path.join(taskFolder.root, "api"), name: "api" },
      ]);
      assert.isTrue(yield* fileSystem.exists(path.join(taskFolder.root, "cache")));
      assert.equal(
        yield* fileSystem.readFileString(path.join(taskFolder.root, "chosen")),
        `${api}\n${web}`,
      );
      assert.equal(
        yield* run(path.join(taskFolder.root, "api"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* worktreeCount(web), 1);

      // Storage cleanup inspects each checkout; the teardown runs once all of them may go.
      yield* (yield* TaskFolders.TaskFolders).remove({
        root: taskFolder.root,
        force: true,
        forget: true,
        projectCommands: "permitted",
        inspect: () => Effect.succeed({ keep: null, force: true }),
      });
      assert.isTrue(yield* fileSystem.exists(path.join(shop, "torn-down")));
      // What the teardown left is removed as usual.
      assert.equal(yield* worktreeCount(api), 1);
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));
    }),
  ),
);

it.live("adopts and restores symlinked layout worktrees with relative Git paths", (ctx) =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const [, major = 0, minor = 0] = (
        /(\d+)\.(\d+)/u.exec(yield* run(tmp, "--version")) ?? []
      ).map(Number);
      if (major < 2 || (major === 2 && minor < 48))
        return ctx.skip("Needs Git 2.48 or later for relative worktree paths.");

      const project = yield* repository("project");
      yield* run(project, "config", "worktree.useRelativePaths", "true");
      yield* run(project, "branch", "feature");
      const checkout = path.join(tmp, "wt");
      yield* fileSystem.writeFileString(
        path.join(project, "layout.cjs"),
        `const { execFileSync } = require("node:child_process");
const { rmdirSync, symlinkSync } = require("node:fs");
const { T3_WORKTREE_PROJECT_PATH: folder, T3_WORKTREE_BRANCH: branch } = process.env;
const checkout = ${JSON.stringify(checkout)};
execFileSync("git", ["worktree", "add", "-q", checkout, branch]);
rmdirSync(folder);
symlinkSync(checkout, folder, process.platform === "win32" ? "junction" : "dir");`,
      );
      yield* fileSystem.writeFileString(
        path.join(project, "t3.json"),
        JSON.stringify({ worktreeLayout: { create: "node layout.cjs" } }),
      );
      state.workspaceRoot = project;
      yield* approveLayoutCommands;

      const { taskFolder } = yield* create("feature");
      assert.isTrue(taskFolder.projectIsWorktree);
      const adminDir = yield* run(taskFolder.projectPath, "rev-parse", "--absolute-git-dir");
      const backlink = (yield* fileSystem.readFileString(path.join(adminDir, "gitdir"))).trim();
      assert.isFalse(path.isAbsolute(backlink));

      const taskFolders = yield* TaskFolders.TaskFolders;
      const { kept } = yield* taskFolders.remove({
        root: taskFolder.root,
        force: false,
        forget: false,
        projectCommands: "permitted",
      });
      assert.deepEqual(kept, []);
      yield* taskFolders.restore({
        taskFolder,
        branch: "feature",
        projectCommands: "permitted",
        recreate: () => Effect.die("the layout command restores the worktree"),
      });
    }),
  ),
);

it.live("keeps a checkout that gained work while its folder's remove command waited its turn", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const ran = path.join(tmp, "ran");
      // The project's teardown clears a checkout's drafts.
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: inSh(
              `mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/api" worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH/api"`,
            ),
            remove: inSh(
              `echo "$T3_WORKTREE_ROOT" >> "${ran}"; rm -f "$T3_WORKTREE_PROJECT_PATH/api/draft.txt"`,
            ),
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api);
      yield* approveLayoutCommands;
      const first = (yield* create("first")).taskFolder;
      const second = (yield* create("second")).taskFolder;
      const draft = path.join(second.root, "api", "draft.txt");
      const taskFolders = yield* TaskFolders.TaskFolders;

      // The first removal's command holds the project's turn until it is let go.
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      state.onLayoutCommand = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
      );
      const holding = yield* taskFolders
        .remove({ root: first.root, force: true, forget: true, projectCommands: "permitted" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);

      // The second removal finds its checkout clean, then waits for the first one's command.
      const inspected = yield* Deferred.make<void>();
      const waiting = yield* taskFolders
        .remove({
          root: second.root,
          force: false,
          forget: true,
          projectCommands: "permitted",
          inspect: () =>
            fileSystem.exists(draft).pipe(
              Effect.orElseSucceed(() => true),
              Effect.map((hasDraft) => ({
                keep: hasDraft ? "has a draft" : null,
                force: false,
              })),
              Effect.tap(() => Deferred.succeed(inspected, undefined)),
            ),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(inspected);
      yield* fileSystem.writeFileString(draft, "work in progress\n");
      yield* Deferred.succeed(finish, undefined);

      yield* Fiber.join(holding);
      const removal = yield* Fiber.join(waiting);
      assert.equal(yield* fileSystem.readFileString(ran), `${first.root}\n`);
      assert.equal(yield* fileSystem.readFileString(draft), "work in progress\n");
      assert.deepInclude(removal.kept, {
        path: path.join(second.root, "api"),
        reason: "has a draft",
      });
    }),
  ),
);

it.live("refuses a forced retry after another thread takes the worktree", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const cwd = yield* repository("shop");
      state.workspaceRoot = cwd;
      const worktreePath = path.join(tmp, "feature");
      yield* run(cwd, "worktree", "add", "-q", "-b", "feature", worktreePath);
      const taskFolders = yield* TaskFolders.TaskFolders;
      const remove = (force: boolean) =>
        taskFolders.removeWorktree({
          cwd,
          path: worktreePath,
          force,
          projectCommands: "permitted",
        });
      const file = path.join(worktreePath, "README.md");
      yield* fileSystem.writeFileString(file, "uncommitted");
      assert.deepEqual(yield* taskFolders.worktreeThreadIds(worktreePath), []);
      yield* remove(false).pipe(Effect.flip);

      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projections.apply(
        threadCreatedEvent("joined", makeThread(threadId, yield* DateTime.now, { worktreePath })),
      );
      yield* fileSystem.writeFileString(file, "new thread's work");
      const retry = yield* remove(true).pipe(Effect.exit);
      assert.equal(yield* fileSystem.readFileString(file), "new thread's work");
      assert.include((yield* Effect.flip(retry)).message, "still used by a thread");
    }),
  ),
);

it.live("finishes removing a worktree after the client that asked disconnects", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const cwd = yield* repository("shop");
      state.workspaceRoot = cwd;
      const parent = path.join(tmp, "worktrees");
      const worktreePath = path.join(parent, "feature");
      yield* run(cwd, "worktree", "add", "-q", "-b", "feature", worktreePath);
      const taskFolders = yield* TaskFolders.TaskFolders;
      const watching = yield* Deferred.make<void>();
      const moving = yield* fileSystem
        .watch(parent, { onReady: () => Deferred.doneUnsafe(watching, Effect.void) })
        .pipe(Stream.runHead, Effect.forkScoped);
      yield* Deferred.await(watching);
      const request = yield* taskFolders
        .removeWorktree({ cwd, path: worktreePath, force: true, projectCommands: "permitted" })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(moving);
      yield* Fiber.interrupt(request);

      // The removal holds the lease until it is done.
      yield* withWorkspaceLease(worktreePath, Effect.void);
      assert.deepEqual(yield* fileSystem.readDirectory(parent), []);
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, ".git", "worktrees", "feature")));
    }).pipe(Effect.scoped),
  ),
);

it.live("keeps a nested checkout until the thread using its task folder is deleted", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api);
      const { taskFolder } = yield* create("feature");
      const nested = taskFolder.repositories[0]!.worktreePath;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const remove = taskFolders.removeWorktree({
        cwd: api,
        path: nested,
        force: true,
        projectCommands: "permitted",
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(threadId, now, { worktreePath: taskFolder.root, archivedAt: now });
      yield* projections.apply(threadCreatedEvent("parent", thread));
      const file = path.join(nested, "draft.txt");
      yield* fileSystem.writeFileString(file, "unsaved work");
      const removal = yield* Effect.exit(remove);
      assert.isTrue(yield* fileSystem.exists(file));
      assert.include((yield* Effect.flip(removal)).message, "still used by a thread");

      yield* projections.apply({
        id: EventId.make("deleted"),
        type: "thread.deleted",
        threadId,
        occurredAt: now,
        payload: { ...thread, deletedAt: now },
      });
      yield* remove;
      assert.isFalse(yield* fileSystem.exists(nested));
      assert.isTrue(yield* fileSystem.exists(taskFolder.root));
    }),
  ),
);

it.live("keeps a worktree while another project's folder lies inside it", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api);
      const taskFolders = yield* TaskFolders.TaskFolders;
      const remove = (target: string) =>
        taskFolders.removeWorktree({
          cwd: api,
          path: target,
          force: true,
          projectCommands: "permitted",
        });

      // A project added through a symbolic link into a plain worktree.
      const plain = path.join(tmp, "plain");
      yield* run(api, "worktree", "add", "-q", "-b", "plain", plain);
      const link = path.join(tmp, "link");
      yield* fileSystem.symlink(plain, link);
      state.otherProjectRoots = [link];
      assert.include((yield* remove(plain).pipe(Effect.flip)).message, "still used");
      assert.isTrue(yield* fileSystem.exists(plain));

      // Removing a task folder's project folder takes its repositories' worktrees with it.
      const { taskFolder } = yield* create("feature", [{ path: api }]);
      state.otherProjectRoots = [taskFolder.repositories[0]!.worktreePath];
      assert.include(
        (yield* remove(taskFolder.projectPath).pipe(Effect.flip)).message,
        "still used",
      );
      assert.isTrue(yield* fileSystem.exists(taskFolder.root));

      state.otherProjectRoots = [];
      yield* remove(plain);
      yield* remove(taskFolder.projectPath);
      assert.isFalse(yield* fileSystem.exists(plain));
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));
    }),
  ),
);

it.live("leaves a project's layout commands out for a request that may not run them", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const ran = path.join(tmp, "ran");
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: inSh(
              `echo create >> "${ran}" && mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/api" worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH/api"`,
            ),
            remove: inSh(`echo remove >> "${ran}"`),
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api);
      yield* approveLayoutCommands;
      const taskFolders = yield* TaskFolders.TaskFolders;

      const refused = yield* taskFolders
        .createForProjectFolder(
          { cwd: shop, refName: "main", newRefName: "feature", path: null },
          { projectCommands: "request-not-permitted" },
        )
        .pipe(Effect.flip);
      assert.include(refused.detail, "not permitted to run");
      assert.isFalse(yield* fileSystem.exists(ran));
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* run(api, "branch", "--list", "feature"), "");

      const { taskFolder } = yield* create("feature");
      assert.equal(yield* fileSystem.readFileString(ran), "create\n");
      // A missing checkout comes back plain, and the folder goes without the project's teardown.
      yield* removeOnceReleased(path.join(taskFolder.root, "api"));
      yield* run(api, "worktree", "prune");
      yield* taskFolders.restore({
        taskFolder,
        branch: "feature",
        projectCommands: "request-not-permitted",
        recreate: (checkout) =>
          run(checkout.repositoryPath, "worktree", "add", "-q", checkout.worktreePath, "feature"),
      });
      assert.equal(yield* worktreeCount(api), 2);
      yield* taskFolders.removeWorktree({
        cwd: api,
        path: taskFolder.root,
        force: true,
        projectCommands: "request-not-permitted",
      });
      assert.equal(yield* fileSystem.readFileString(ran), "create\n");
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));
    }),
  ),
);

it.live(
  "removes what a failed layout command checked out, and refuses a checkout it cannot own",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        // Not chosen, so the thread's branch name is not moved past the `feature` it has.
        const web = yield* repository("shop/web");
        yield* run(web, "branch", "feature");
        state.workspaceRoot = shop;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const attempt = Effect.fnUntraced(function* (command: string) {
          yield* fileSystem.writeFileString(
            path.join(shop, "t3.json"),
            JSON.stringify({ worktreeLayout: { create: inSh(command) } }),
          );
          yield* approveLayoutCommands;
          const plan = yield* taskFolders.plan({ projectId, repositories: [{ path: api }] });
          return yield* taskFolders
            .create({
              plan: plan!,
              branch: "feature",
              projectStart: { refName: "main", baseRefName: "main" },
              startFromOrigin: false,
              projectCommands: "permitted",
            })
            .pipe(Effect.flip);
        });

        yield* attempt(
          'mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/api" worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH/api" && exit 1',
        );
        assert.equal(yield* worktreeCount(api), 1);

        // A clone has no worktree registration to remove, and no thread branch to rename.
        const refused = yield* attempt(
          'mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git clone -q "$T3_PROJECT_ROOT/api" "$T3_WORKTREE_PROJECT_PATH/api"',
        );
        assert.include(refused.detail, "is not a Git worktree of");

        // The refused checkout's folder is deleted, so its registration must go too.
        const wrongBranch = yield* attempt(
          'mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/api" worktree add -q -b other "$T3_WORKTREE_PROJECT_PATH/api"',
        );
        assert.include(wrongBranch.detail, "is not on the branch feature");
        assert.equal(yield* worktreeCount(api), 1);

        // A branch that was there before the command checked it out outlives the rollback.
        yield* attempt(
          'mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/web" worktree add -q "$T3_WORKTREE_PROJECT_PATH/web" "$T3_WORKTREE_BRANCH" && exit 1',
        );
        assert.equal(yield* worktreeCount(web), 1);
        assert.deepEqual((yield* run(web, "branch", "--format=%(refname:short)")).split("\n"), [
          "feature",
          "main",
        ]);
      }),
    ),
);

// A project that is itself a linked worktree registers its worktrees in the repository it follows.
it.live.each([{ linked: false }, { linked: true }])(
  "runs the layout command of a project that tracks no other repository, linked worktree=$linked",
  ({ linked }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const origin = yield* repository(linked ? "origin" : "mono");
        const mono = path.join(tmp, "mono");
        if (linked) yield* run(origin, "worktree", "add", "-q", "-b", "dev", mono);
        yield* fileSystem.writeFileString(
          path.join(mono, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: inSh(
                '(git worktree add -q "$T3_WORKTREE_PROJECT_PATH" "$T3_WORKTREE_BRANCH" 2>/dev/null || git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH") && touch "$T3_WORKTREE_PROJECT_PATH/prepared"',
              ),
            },
          }),
        );
        state.workspaceRoot = mono;
        state.trackedFolders = [];
        yield* approveLayoutCommands;

        const { taskFolder } = yield* create("feature");

        assert.isTrue(taskFolder.projectIsWorktree);
        assert.deepEqual(taskFolder.repositories, []);
        assert.equal(
          yield* run(taskFolder.projectPath, "symbolic-ref", "--short", "HEAD"),
          "feature",
        );
        const prepared = path.join(taskFolder.projectPath, "prepared");
        assert.isTrue(yield* fileSystem.exists(prepared));

        // A folder that went missing is rebuilt by the same command, not as a bare checkout.
        const taskFolders = yield* TaskFolders.TaskFolders;
        yield* removeOnceReleased(taskFolder.root);
        yield* run(mono, "worktree", "prune");
        yield* taskFolders.restore({
          taskFolder,
          branch: "feature",
          projectCommands: "permitted",
          recreate: () => Effect.die("the layout command rebuilds the folder"),
        });
        assert.isTrue(yield* fileSystem.exists(prepared));

        yield* taskFolders.remove({
          root: taskFolder.root,
          force: true,
          forget: true,
          projectCommands: "permitted",
        });
        assert.equal(yield* worktreeCount(mono), linked ? 2 : 1);
      }),
    ),
);

// Reftable repositories keep `ref: refs/heads/.invalid` in HEAD whatever is checked out.
it.live("adopts a layout command's worktree in a reftable repository", (ctx) =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run } = yield* fixture;
      const [, major = 0, minor = 0] = (
        /(\d+)\.(\d+)/u.exec(yield* run(tmp, "--version")) ?? []
      ).map(Number);
      if (major < 2 || (major === 2 && minor < 45))
        return ctx.skip("Needs Git 2.45 or later for reftable.");
      const mono = path.join(tmp, "mono");
      yield* fileSystem.makeDirectory(mono, { recursive: true });
      yield* run(mono, "init", "-b", "main", "--ref-format=reftable");
      writeGitIdentity(mono);
      yield* fileSystem.writeFileString(
        path.join(mono, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: inSh(
              'git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"',
            ),
          },
        }),
      );
      yield* run(mono, "add", ".");
      yield* run(mono, "commit", "-m", "initial");
      state.workspaceRoot = mono;
      state.trackedFolders = [];
      yield* approveLayoutCommands;

      const { taskFolder } = yield* create("feature");

      assert.isTrue(taskFolder.projectIsWorktree);
      assert.equal(
        yield* run(taskFolder.projectPath, "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
    }),
  ),
);

it.live("starts a repository added later from the thread's base branch", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const web = yield* repository("shop/web");
      const api = yield* repository("shop/api");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(web, api);
      yield* run(api, "switch", "-c", "release");
      yield* run(api, "commit", "--allow-empty", "-m", "release work");
      yield* run(api, "switch", "main");
      const { taskFolder, branch } = yield* create("feature", [{ path: web }], "release");
      state.thread = { worktreePath: taskFolder.projectPath, branch };

      yield* (yield* TaskFolders.TaskFolders).addRepository({ threadId, repositoryPath: api });

      const checkout = path.join(taskFolder.root, "api");
      assert.equal(yield* run(checkout, "branch", "--show-current"), branch);
      assert.equal(yield* run(checkout, "log", "-1", "--format=%s"), "release work");
    }),
  ),
);

it.live(
  "keeps the base branch through a rename, and uses the default one where none is stored",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { path, tmp, run, repository } = yield* fixture;
        const web = yield* repository("shop/web");
        const api = yield* repository("shop/api");
        state.workspaceRoot = path.join(tmp, "shop");
        state.trackedFolders = tracked(web, api);
        yield* run(api, "switch", "-c", "release");
        yield* run(api, "commit", "--allow-empty", "-m", "release work");
        yield* run(api, "switch", "main");
        const folders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;
        const addApi = Effect.fnUntraced(function* (root: string) {
          yield* folders.addRepository({ threadId, repositoryPath: api });
          return yield* run(path.join(root, "api"), "log", "-1", "--format=%D %s");
        });

        const renamed = yield* create("temporary", [{ path: web }], "origin/release");
        const { branch } = yield* folders.renameBranch({
          root: renamed.taskFolder.root,
          oldBranch: renamed.branch,
          newBranch: "fix-login",
        });
        state.thread = { worktreePath: renamed.taskFolder.projectPath, branch };
        assert.equal(
          yield* addApi(renamed.taskFolder.root),
          "HEAD -> fix-login, release release work",
        );
        assert.equal(
          (yield* store.findContaining(renamed.taskFolder.root))?.baseBranch,
          "origin/release",
        );

        // As a folder recorded before the base branch was.
        const older = yield* create("older", [{ path: web }], "release");
        const { baseBranch: _, ...record } = older.taskFolder;
        yield* store.put(record);
        state.thread = { worktreePath: older.taskFolder.projectPath, branch: older.branch };
        assert.match(yield* addApi(older.taskFolder.root), /initial$/);
      }),
    ),
);

it.live("starts each repository from the base branch where it has one", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* run(api, "checkout", "-b", "release");
      yield* run(api, "commit", "--allow-empty", "-m", "release work");
      yield* run(api, "checkout", "main");
      yield* run(api, "tag", "release", "main");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);

      const { taskFolder } = yield* create("feature", undefined, "release");

      const head = (cwd: string, ref: string) => run(cwd, "rev-parse", ref);
      assert.equal(
        yield* head(path.join(taskFolder.root, "api"), "HEAD"),
        yield* head(api, "refs/heads/release"),
      );
      assert.equal(
        yield* head(path.join(taskFolder.root, "web"), "HEAD"),
        yield* head(web, "main"),
      );
      // A worktree an existing thread asks for starts its repositories from the chosen base too.
      const requested = yield* (yield* TaskFolders.TaskFolders).createForProjectFolder(
        { cwd: state.workspaceRoot, refName: "release", newRefName: "later", path: null },
        { projectCommands: "permitted" },
      );
      assert.equal(
        yield* head(path.join(requested!.worktree.path, "api"), "HEAD"),
        yield* head(api, "refs/heads/release"),
      );

      // `HEAD` is what a client sends for no base: the local default branch, unpushed work and
      // all, not the remote's last-fetched one.
      yield* run(tmp, "clone", "-q", "--bare", web, "web-origin.git");
      yield* run(web, "remote", "add", "origin", path.join(tmp, "web-origin.git"));
      yield* run(web, "fetch", "-q", "origin");
      yield* run(web, "remote", "set-head", "origin", "main");
      yield* run(web, "commit", "--allow-empty", "-m", "unpushed");
      const unset = yield* create("no-base", [{ path: web }], "HEAD");
      assert.equal(
        yield* head(path.join(unset.taskFolder.root, "web"), "HEAD"),
        yield* head(web, "main"),
      );

      // Only the remote has published. A local branch named origin/published tracks main.
      yield* run(web, "push", "origin", "HEAD:refs/heads/published");
      yield* run(web, "branch", "--track", "origin/published", "refs/remotes/origin/main");
      for (const fresh of [false, true]) {
        const result = yield* create(
          fresh ? "fresh" : "cached",
          [{ path: web }],
          "published",
          fresh,
        );
        assert.equal(
          yield* head(path.join(result.taskFolder.root, "web"), "HEAD"),
          yield* head(web, "refs/remotes/origin/published"),
        );
      }
    }),
  ),
);

it.live.each([{ baseBranch: "main" }, { baseBranch: "HEAD" }])(
  "starts a layout command's repository from its default branch, base=$baseBranch",
  ({ baseBranch }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository } = yield* fixture;
        const api = yield* repository("shop/api");
        yield* run(api, "switch", "-c", "dev");
        yield* run(api, "commit", "--allow-empty", "-m", "dev work");
        const shop = path.join(tmp, "shop");
        yield* fileSystem.writeFileString(
          path.join(shop, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: inSh(
                'git -C "$T3_PROJECT_ROOT/api" worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH/api" "${T3_WORKTREE_BASE:-main}"',
              ),
            },
          }),
        );
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api);
        yield* approveLayoutCommands;

        const { taskFolder } = yield* create("feature", undefined, baseBranch);

        const checkout = path.join(taskFolder.projectPath, "api");
        assert.equal(yield* run(checkout, "log", "-1", "--format=%s"), "initial");
      }),
    ),
);

it.live("gives parallel renames in shared repositories distinct branch names", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(yield* repository("shop/api"), yield* repository("shop/web"));
      const folders = yield* TaskFolders.TaskFolders;
      const launches = [yield* create("temp-a"), yield* create("temp-b")];
      const results = yield* Effect.forEach(
        launches,
        ({ taskFolder, branch }) =>
          folders
            .renameBranch({ root: taskFolder.root, oldBranch: branch, newBranch: "fix-login" })
            .pipe(Effect.result),
        { concurrency: 2 },
      );
      const names = yield* Effect.forEach(launches, ({ taskFolder }) =>
        Effect.forEach(taskFolder.repositories, ({ worktreePath }) =>
          run(worktreePath, "branch", "--show-current"),
        ),
      );
      for (const branch of ["fix-login", "fix-login-2"]) {
        assert.lengthOf(
          names.filter((pair) => pair.every((name) => name === branch)),
          1,
        );
      }
      for (const result of results) {
        yield* Effect.fromResult(result);
      }
    }),
  ),
);

it.live("gives every repository one branch name when one of them already has it", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* run(web, "branch", "Feature");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);

      const { taskFolder, branch } = yield* create("feature");

      assert.equal(branch, "feature-2");
      for (const repositoryWorktree of taskFolder.repositories) {
        assert.equal(
          yield* run(repositoryWorktree.worktreePath, "symbolic-ref", "--short", "HEAD"),
          "feature-2",
        );
      }
      assert.deepEqual((yield* run(api, "branch", "--format=%(refname:short)")).split("\n"), [
        "feature-2",
        "main",
      ]);

      const renamed = yield* (yield* TaskFolders.TaskFolders).renameBranch({
        root: taskFolder.root,
        oldBranch: "feature-2",
        // Taken in `web` only, so every checkout moves past it together.
        newBranch: "feature",
      });
      assert.equal(renamed.branch, "feature-2");
      yield* run(api, "branch", "fix-login");
      // Earlier runs left the first 50 names taken across the two repositories.
      yield* (yield* GitVcsDriver.GitVcsDriver).execute({
        operation: "task-folders-test",
        cwd: web,
        args: ["update-ref", "--stdin"],
        stdin: Array.from(
          { length: 49 },
          (_, index) => `create refs/heads/fix-login-${index + 2} HEAD\n`,
        ).join(""),
      });
      yield* run(api, "branch", "Fix-Login-51/child");
      assert.deepEqual(
        yield* (yield* TaskFolders.TaskFolders).renameBranch({
          root: taskFolder.root,
          oldBranch: "feature-2",
          newBranch: "fix-login",
        }),
        {
          branch: "fix-login-52",
          checkouts: taskFolder.repositories.map((entry) => entry.worktreePath),
        },
      );
      for (const checkout of taskFolder.repositories) {
        assert.equal(yield* run(checkout.worktreePath, "branch", "--show-current"), "fix-login-52");
      }
    }),
  ),
);

it.live("flattens a branch name whose parent path is a branch in one repository", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* run(web, "branch", "Dev");
      yield* run(web, "branch", "feat");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);

      const { taskFolder, branch } = yield* create("dev/abcd1234");
      assert.equal(branch, "dev-abcd1234");
      const renamed = yield* (yield* TaskFolders.TaskFolders).renameBranch({
        root: taskFolder.root,
        oldBranch: branch,
        newBranch: "Feat/add-search",
      });
      assert.equal(renamed.branch, "Feat-add-search");
      assert.equal(
        yield* run(path.join(taskFolder.root, "web"), "symbolic-ref", "--short", "HEAD"),
        "Feat-add-search",
      );
    }),
  ),
);

it.live("removes what it created when one repository fails", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const api = yield* repository("shop/api");
      // Git keeps its worktrees in a folder of this name, so none can be added here.
      const broken = yield* repository("shop/broken");
      yield* fileSystem.writeFileString(path.join(broken, ".git", "worktrees"), "");
      yield* fileSystem.writeFileString(path.join(tmp, "shop", "AGENTS.md"), "rules\n");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, broken);
      const config = yield* ServerConfig.ServerConfig;

      // Named, so neither may be left out.
      const error = yield* create("feature", [{ path: api }, { path: broken }]).pipe(Effect.flip);

      assert.include(String((error as { readonly detail?: string }).detail), "broken worktree");
      assert.equal(yield* worktreeCount(api), 1);
      assert.equal(yield* run(api, "branch", "--format=%(refname:short)"), "main");
      assert.deepEqual(yield* fileSystem.readDirectory(path.join(config.worktreesDir, "shop")), []);
      assert.deepEqual(yield* (yield* TaskFolderStore.TaskFolderStore).list, []);
      assert.isTrue(yield* fileSystem.exists(path.join(tmp, "shop", "AGENTS.md")));
    }),
  ),
);

it.live("keeps a branch another process made while a cancelled checkout waited", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { tmp, path, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const app = yield* repository("shop/app");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, app);
      const waiting = yield* Deferred.make<void>();
      state.onCreateWorktree = (cwd) =>
        cwd === app
          ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void;

      const fiber = yield* create("feature", [{ path: api }, { path: app }]).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      yield* run(app, "branch", "feature", "HEAD");
      yield* Fiber.interrupt(fiber);

      assert.equal(
        yield* run(app, "branch", "--list", "feature", "--format=%(refname:short)"),
        "feature",
      );
    }),
  ),
);

// Windows has no FIFO for the hook to signal through.
it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "deletes the branch it made when cancelled during a checkout hook",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, tmp, path, run, repository, worktreeCount } = yield* fixture;
        const api = yield* repository("shop/api");
        const app = yield* repository("shop/app");
        state.workspaceRoot = path.join(tmp, "shop");
        state.trackedFolders = tracked(api, app);
        // Unlocked, the registration no longer carries createWorktree's reason, so it cannot be
        // released and the branch cannot be deleted while the checkout still holds it.
        const started = path.join(tmp, "hook-started");
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) =>
              NodeChildProcess.execFile("mkfifo", [started], (error) =>
                error ? reject(error) : resolve(),
              ),
            ),
        );
        const hook = path.join(app, ".git", "hooks", "post-checkout");
        yield* fileSystem.writeFileString(
          hook,
          `#!/bin/sh\ngit worktree unlock "$PWD"\necho started > "${started}"\nsleep 2\n`,
        );
        yield* fileSystem.chmod(hook, 0o755);

        const fiber = yield* create("feature", [{ path: api }, { path: app }]).pipe(
          Effect.forkChild,
        );
        yield* Effect.promise(() => NodeFSP.readFile(started, "utf8"));
        yield* Fiber.interrupt(fiber);

        assert.equal(yield* run(app, "branch", "--list", "feature"), "");
        assert.equal(yield* worktreeCount(app), 1);
      }),
    ),
);

it.live("stops a multi-repository folder when interrupted while a submodule clones", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      // A remote that accepts the clone's request and never answers, like a very large one.
      let markRequested = () => {};
      const requested = new Promise<void>((resolve) => {
        markRequested = resolve;
      });
      const sockets = new Set<NodeNet.Socket>();
      const server = NodeHttp.createServer(() => markRequested());
      server.on("connection", (socket) => sockets.add(socket));
      yield* Effect.acquireRelease(
        Effect.callback<number>((resume) => {
          server.listen(0, "127.0.0.1", () =>
            resume(Effect.succeed((server.address() as NodeNet.AddressInfo).port)),
          );
        }),
        () =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      ).pipe(
        Effect.tap((port) =>
          Effect.gen(function* () {
            const api = yield* repository("shop/api");
            const app = yield* repository("shop/app");
            yield* fileSystem.writeFileString(
              path.join(app, ".gitmodules"),
              `[submodule "big"]\n\tpath = vendor/big\n\turl = http://127.0.0.1:${port}/big.git\n`,
            );
            const head = yield* run(app, "rev-parse", "HEAD");
            yield* run(app, "update-index", "--add", "--cacheinfo", `160000,${head},vendor/big`);
            yield* run(app, "add", ".gitmodules");
            yield* run(app, "commit", "-m", "big submodule");
            state.workspaceRoot = path.join(tmp, "shop");
            state.trackedFolders = tracked(api, app);
          }),
        ),
      );

      const fiber = yield* create("feature", [
        { path: path.join(tmp, "shop", "api") },
        { path: path.join(tmp, "shop", "app") },
      ]).pipe(Effect.forkChild);
      yield* Effect.promise(() => requested);

      const stopped = yield* Fiber.interrupt(fiber).pipe(
        Effect.timeoutOption("5 seconds"),
        Effect.map(Option.isSome),
      );
      // Let the clone fail so the fiber can end either way.
      for (const socket of sockets) socket.destroy();
      server.close();
      yield* Fiber.await(fiber);

      assert.isTrue(stopped, "the clone kept the interrupt waiting");
      for (const name of ["api", "app"]) {
        assert.equal(yield* worktreeCount(path.join(tmp, "shop", name)), 1);
      }
    }),
  ),
);

it.live("leaves out a repository found in the project when its worktree fails", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository, worktreeCount } = yield* fixture;
      const project = yield* repository("p");
      yield* fileSystem.writeFileString(path.join(project, ".gitignore"), "tmp/\n");
      yield* run(project, "add", ".");
      yield* run(project, "commit", "-m", "ignore tmp");
      const lib = yield* repository("p/vendor/lib");
      // A stray copy nobody added; Git keeps its worktrees in a folder of this name.
      const copy = yield* repository("p/tmp/copy");
      yield* fileSystem.writeFileString(path.join(copy, ".git", "worktrees"), "");
      state.workspaceRoot = project;
      state.trackedFolders = [];
      const taskFolders = yield* TaskFolders.TaskFolders;
      const plan = yield* taskFolders.plan({ projectId });
      assert.deepEqual(plan?.optionalRepositories?.toSorted(), [copy, lib].toSorted());

      const { taskFolder, skippedRepositories } = yield* create("feature");

      assert.deepEqual(
        taskFolder.repositories.map((checkout) => checkout.repositoryPath),
        [lib],
      );
      assert.deepEqual(
        skippedRepositories.map((skipped) => skipped.path),
        [copy],
      );
      assert.include(skippedRepositories[0]!.detail, "copy worktree");
      assert.include(
        TaskFolders.leftOutRepositoriesDetail(skippedRepositories),
        "Continued without it.",
      );
      assert.equal(yield* worktreeCount(copy), 1);
      assert.equal(
        yield* run(taskFolder.projectPath, "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.lengthOf(yield* (yield* TaskFolderStore.TaskFolderStore).list, 1);

      // A worktree request with no way to show a warning leaves nothing out.
      const error = yield* taskFolders
        .createForProjectFolder(
          { cwd: project, refName: "main", newRefName: "other", path: null },
          { projectCommands: "permitted" },
        )
        .pipe(Effect.flip);
      assert.include(error.detail, "copy worktree");
      assert.lengthOf(yield* (yield* TaskFolderStore.TaskFolderStore).list, 1);
    }),
  ),
);

it.live("fails a plain folder whose every found repository fails", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const broken = yield* repository("shop/broken");
      yield* fileSystem.writeFileString(path.join(broken, ".git", "worktrees"), "");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = [];

      const error = yield* create("feature").pipe(Effect.flip);

      assert.include(String((error as { readonly detail?: string }).detail), "broken worktree");
      assert.isDefined((error as { readonly cause?: unknown }).cause);
      assert.deepEqual(yield* (yield* TaskFolderStore.TaskFolderStore).list, []);
    }),
  ),
);

it.live("leaves out a found folder that holds only a bare repository and its worktrees", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const store = yield* TaskFolderStore.TaskFolderStore;
      const shop = path.join(tmp, "shop");
      const container = path.join(shop, "tools");
      const source = yield* repository("source");
      yield* run(tmp, "clone", "--bare", source, path.join(container, ".bare"));
      yield* fileSystem.writeFileString(path.join(container, ".git"), "gitdir: ./.bare\n");
      yield* run(container, "worktree", "add", "main", "main");
      state.workspaceRoot = shop;
      state.trackedFolders = [];

      const alone = yield* create("feature").pipe(Effect.flip);
      assert.include(alone.detail, "branches in tools");
      assert.deepEqual(yield* store.list, []);

      const api = yield* repository("shop/api");
      const found = yield* create("feature");
      assert.deepEqual(
        found.taskFolder.repositories.map((checkout) => checkout.repositoryPath),
        [api],
      );
      assert.deepEqual(
        found.skippedRepositories.map((skipped) => skipped.path),
        [container],
      );

      const named = { projectId, repositories: [{ path: api }, { path: container }] };
      const start = {
        branch: "named",
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      } as const;
      const agentPlan = yield* taskFolders.plan({ ...named, discoveredOptional: true });
      const delegated = yield* taskFolders.create({ ...start, plan: agentPlan! });
      assert.deepEqual(
        delegated.skippedRepositories.map((skipped) => skipped.path),
        [container],
      );
      const personPlan = yield* taskFolders.plan(named);
      const refused = yield* taskFolders
        .create({ ...start, branch: "chosen", plan: personPlan! })
        .pipe(Effect.flip);
      assert.include(refused.detail, "branches in tools");
    }),
  ),
);

it.live("selects every tracked repository up to eight and none beyond", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      // Outside the project folder, so the stored list alone says which are tracked.
      const folders = yield* Effect.forEach(
        Array.from({ length: 9 }, (_, index) => `repos/r${index}`),
        repository,
        { concurrency: 3 },
      );
      const plain = path.join(tmp, "shop", "notes");
      yield* fileSystem.makeDirectory(plain, { recursive: true });
      state.workspaceRoot = path.join(tmp, "shop");

      state.trackedFolders = tracked(plain);
      assert.isNull(yield* taskFolders.plan({ projectId }));
      // A named choice is refused, not dropped, when the project has no repository left.
      assert.include(
        (yield* taskFolders.plan({ projectId, repositories: [{ path: plain }] }).pipe(Effect.flip))
          .detail,
        "is not a Git repository",
      );

      state.trackedFolders = tracked(...folders.slice(0, 8), plain);
      assert.lengthOf((yield* taskFolders.plan({ projectId }))!.repositories, 8);

      state.trackedFolders = tracked(...folders, plain);
      assert.lengthOf((yield* taskFolders.plan({ projectId }))!.repositories, 0);
      assert.lengthOf((yield* taskFolders.plan({ projectId, uncapped: true }))!.repositories, 9);
      const chosen = yield* taskFolders.plan({
        projectId,
        repositories: [{ path: folders[8]! }, { path: `${folders[8]!}${path.sep}` }],
      });
      assert.deepEqual(chosen?.repositories, [{ name: "r8", path: folders[8]! }]);
      assert.isFalse(chosen?.projectIsRepository);

      for (const [requested, detail] of [
        [path.join(tmp, "shop", "untracked"), "is not a tracked folder"],
        [plain, "is not a Git repository"],
      ] as const) {
        const error = yield* taskFolders
          .plan({ projectId, repositories: [{ path: requested }] })
          .pipe(Effect.flip);
        assert.include(error.detail, detail);
      }
    }),
  ),
);

it.live(
  "links the other entries of every folder on the way to a repository added deep inside a link",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository, isLink } = yield* fixture;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        yield* fileSystem.makeDirectory(path.join(shop, "tools", "libs"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(shop, "tools", "libs", "notes.md"), "notes\n");
        state.workspaceRoot = shop;
        // Too deep for the scan to find, so someone added it as a folder.
        state.trackedFolders = tracked(path.join(shop, "tools", "libs", "deep"));
        const { taskFolder } = yield* create("feature", [{ path: api }]);
        const root = taskFolder.root;
        assert.isTrue(yield* isLink(path.join(root, "tools")));
        state.thread = { worktreePath: root, branch: "feature" };
        // Cloned two folders down after the task folder exists.
        const deep = yield* repository("shop/tools/libs/deep");

        yield* taskFolders.addRepository({ threadId, repositoryPath: deep });
        assert.isTrue(yield* isLink(path.join(root, "tools", "libs", "notes.md")));
        assert.equal(
          yield* fileSystem.readLink(path.join(root, "tools", "libs", "notes.md")),
          path.join(shop, "tools", "libs", "notes.md"),
        );
      }),
    ),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "puts a link back when the folders on the way to a deep repository cannot all be opened",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, repository } = yield* fixture;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        const libs = path.join(shop, "tools", "libs");
        yield* fileSystem.makeDirectory(libs, { recursive: true });
        yield* fileSystem.writeFileString(path.join(shop, "tools", "run.sh"), "#!/bin/sh\n");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(path.join(libs, "deep"));
        const { taskFolder } = yield* create("feature", [{ path: api }]);
        const tools = path.join(taskFolder.root, "tools");
        state.thread = { worktreePath: taskFolder.root, branch: "feature" };
        const deep = yield* repository("shop/tools/libs/deep");
        const { addRepository } = yield* TaskFolders.TaskFolders;
        const add = addRepository({ threadId, repositoryPath: deep });

        // Entered but not listed, so opening stops halfway.
        yield* fileSystem.chmod(libs, 0o311);
        yield* add.pipe(Effect.flip, Effect.ensuring(Effect.ignore(fileSystem.chmod(libs, 0o755))));

        assert.equal(yield* fileSystem.readLink(tools), path.join(shop, "tools"));
        assert.isTrue(yield* fileSystem.exists(path.join(shop, "tools", "run.sh")));
        yield* add;
        assert.isTrue(yield* fileSystem.exists(path.join(tools, "libs", "deep", ".git")));
      }),
    ),
);

it.live("adds a repository to an existing task folder on the thread's branch", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* fileSystem.makeDirectory(path.join(shop, "tools"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(shop, "taken"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(shop, "unborn"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(shop, "tools", "run.sh"), "#!/bin/sh\n");
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature", [{ path: api }]);
      const root = taskFolder.root;
      assert.isTrue(yield* isLink(path.join(root, "tools")));
      state.thread = { worktreePath: root, branch: "feature" };
      // `late` and `taken` become repositories only after the task folder exists.
      const late = yield* repository("shop/tools/late");
      const taken = yield* repository("shop/taken");

      const withWeb = yield* taskFolders.addRepository({ threadId, repositoryPath: web });
      assert.deepEqual(
        withWeb.repositories.map((entry) => entry.worktreePath),
        [path.join(root, "api"), path.join(root, "web")],
      );
      assert.equal(
        yield* run(path.join(root, "web"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );

      // The thread's record can lag a rename of its branch; the checkouts say which one it is.
      state.thread = { worktreePath: root, branch: "name-before-the-rename" };
      // The link that stood for `tools` becomes a folder: the worktree, and links to the rest.
      yield* taskFolders.addRepository({ threadId, repositoryPath: late });
      assert.isFalse(yield* isLink(path.join(root, "tools")));
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "tools", "run.sh")),
        path.join(shop, "tools", "run.sh"),
      );
      assert.equal(
        yield* run(path.join(root, "tools", "late"), "symbolic-ref", "--short", "HEAD"),
        "feature",
      );
      assert.equal(yield* run(late, "symbolic-ref", "--short", "HEAD"), "main");

      // The link to the original checkout is one this service made; a folder with files is not.
      yield* fileSystem.remove(path.join(root, "taken"));
      yield* fileSystem.makeDirectory(path.join(root, "taken"));
      yield* fileSystem.writeFileString(path.join(root, "taken", "draft.md"), "mine\n");
      for (const [repositoryPath, detail] of [
        [taken, "already holds files"],
        [web, "already has a worktree"],
        [path.join(shop, "nowhere"), "is not a tracked folder"],
      ] as const) {
        const error = yield* taskFolders
          .addRepository({ threadId, repositoryPath })
          .pipe(Effect.flip);
        assert.include(error.detail, detail);
      }
      assert.lengthOf((yield* taskFolders.find(root))!.repositories, 3);

      // A repository with no commit gets no worktree, and the link it stood behind comes back.
      const unborn = path.join(shop, "unborn");
      yield* run(unborn, "init", "-b", "main");
      yield* taskFolders.addRepository({ threadId, repositoryPath: unborn }).pipe(Effect.flip);
      assert.equal(yield* fileSystem.readLink(path.join(root, "unborn")), unborn);

      // A copy of a checkout Git registered elsewhere is not the thread's worktree: it is not
      // restored over, nor resumed in.
      const webWorktree = path.join(root, "web");
      const moved = path.join(tmp, "web-moved");
      yield* run(web, "worktree", "move", webWorktree, moved);
      yield* fileSystem.copy(moved, webWorktree);
      const refused = yield* taskFolders
        .restore({
          taskFolder: (yield* taskFolders.find(root))!,
          branch: "feature",
          projectCommands: "permitted",
          recreate: () => Effect.die("an existing checkout is never recreated"),
        })
        .pipe(Effect.flip);
      assert.include(refused.detail, "is not a worktree of");
    }),
  ),
);

it.live.each(["is deleted", "leaves the worktree"] as const)(
  "adds no repository for a thread that %s while the add waits its turn",
  (change) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const web = yield* repository("shop/web");
        const api = yield* repository("shop/api");
        state.workspaceRoot = path.join(tmp, "shop");
        state.trackedFolders = tracked(web, api);
        const { taskFolder, branch } = yield* create("feature", [{ path: web }]);
        const thread = { worktreePath: taskFolder.projectPath, branch };
        state.thread = thread;
        const held = yield* Deferred.make<void>();
        const threadRead = yield* Deferred.make<void>();
        state.onThreadRead = Deferred.succeed(threadRead, undefined);
        const holder = yield* withWorkspaceLease(
          taskFolder.projectPath,
          Effect.gen(function* () {
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(threadRead);
            state.thread =
              change === "is deleted"
                ? { ...thread, deletedAt: yield* DateTime.now }
                : { worktreePath: null, branch: null };
          }),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(held);

        const refused = yield* (yield* TaskFolders.TaskFolders)
          .addRepository({ threadId, repositoryPath: api })
          .pipe(Effect.flip);
        yield* Fiber.join(holder);

        assert.include(refused.detail, "does not work in a worktree");
        assert.isFalse(yield* fileSystem.exists(path.join(taskFolder.root, "api", ".git")));
        assert.equal(yield* worktreeCount(api), 1);
        assert.equal(yield* run(api, "branch", "--list", branch), "");
      }),
    ),
);

it.live("holds the folder while it renames a branch or removes a worktree", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const web = yield* repository("shop/web");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(web);
      const taskFolders = yield* TaskFolders.TaskFolders;
      const { taskFolder, branch } = yield* create("feature", [{ path: web }]);
      const single = path.join(tmp, "single");
      yield* run(web, "worktree", "add", "-b", "single", single);
      let heldDuring: boolean[] = [];
      const contend = (folder: string) =>
        Effect.gen(function* () {
          let entered = false;
          yield* withWorkspaceLease(
            folder,
            Effect.sync(() => {
              entered = true;
            }),
          ).pipe(Effect.forkDetach({ startImmediately: true }));
          heldDuring.push(!entered);
        });

      state.onBranchListing = contend(taskFolder.projectPath);
      yield* taskFolders.renameBranch({
        root: taskFolder.root,
        oldBranch: branch,
        newBranch: "renamed",
      });
      assert.deepEqual(heldDuring, [true]);

      for (const target of [single, taskFolder.projectPath]) {
        heldDuring = [];
        state.onWorktreePathsRead = contend(target);
        yield* taskFolders.removeWorktree({
          cwd: web,
          path: target,
          force: true,
          projectCommands: "permitted",
        });
        assert.deepEqual(heldDuring, [true], target);
        assert.isFalse(yield* fileSystem.exists(target));
      }
    }),
  ),
);

it.live("names a checkout added while the rename waited among the renamed ones", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { path, tmp, run, repository } = yield* fixture;
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      state.workspaceRoot = path.join(tmp, "shop");
      state.trackedFolders = tracked(api, web);
      const taskFolders = yield* TaskFolders.TaskFolders;
      const { taskFolder, branch } = yield* create("feature", [{ path: api }]);
      state.thread = { worktreePath: taskFolder.projectPath, branch };
      const renaming =
        yield* Deferred.make<
          Effect.Effect<{ branch: string; checkouts: ReadonlyArray<string> }, TaskFolderError>
        >();
      state.onCreateWorktree = () =>
        taskFolders
          .renameBranch({ root: taskFolder.root, oldBranch: branch, newBranch: "renamed" })
          .pipe(
            Effect.forkDetach({ startImmediately: true }),
            Effect.flatMap((fiber) => Deferred.succeed(renaming, Fiber.join(fiber))),
          );
      const added = yield* taskFolders.addRepository({
        threadId: ThreadId.make("thread:adds"),
        repositoryPath: web,
      });
      const renamed = yield* Effect.flatten(Deferred.await(renaming));
      const checkouts = added.repositories.map((entry) => entry.worktreePath);
      assert.equal(checkouts.length, 2);
      assert.sameMembers([...renamed.checkouts], checkouts);
      for (const checkout of checkouts)
        assert.equal(yield* run(checkout, "branch", "--show-current"), "renamed");
    }),
  ),
);

it.live("takes back a checkout whose hook failed when creating a task folder", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      state.workspaceRoot = shop;
      // Git keeps a worktree whose post-checkout hook failed.
      const hook = path.join(api, ".git", "hooks", "post-checkout");
      yield* fileSystem.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fileSystem.chmod(hook, 0o755);

      yield* create("feature", [{ path: api }]).pipe(Effect.flip);
      assert.equal(yield* worktreeCount(api), 1);
      assert.notInclude(yield* run(api, "branch", "--list", "feature"), "feature");
    }),
  ),
);

it.live("keeps the link to a repository inside a linked folder when adding it fails", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const unborn = path.join(shop, "tools", "unborn");
      yield* fileSystem.makeDirectory(unborn, { recursive: true });
      yield* fileSystem.writeFileString(path.join(shop, "tools", "run.sh"), "#!/bin/sh\n");
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature", [{ path: api }]);
      const root = taskFolder.root;
      assert.isTrue(yield* isLink(path.join(root, "tools")));
      state.thread = { worktreePath: root, branch: "feature" };
      // Made a repository after the thread folder was laid out.
      yield* run(unborn, "init", "-b", "main");

      // A repository with no commit gets no worktree, and the thread folder still shows it.
      yield* taskFolders.addRepository({ threadId, repositoryPath: unborn }).pipe(Effect.flip);
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "tools", "run.sh")),
        path.join(shop, "tools", "run.sh"),
      );
      assert.isTrue(yield* fileSystem.exists(path.join(root, "tools", "unborn")));
    }),
  ),
);

it.live("takes back a checkout whose hook failed and restores the repository's link", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      yield* fileSystem.makeDirectory(path.join(shop, "tools"), { recursive: true });
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature", [{ path: api }]);
      const root = taskFolder.root;
      state.thread = { worktreePath: root, branch: "feature" };
      const web = yield* repository("shop/tools/web");
      // Git keeps a worktree whose post-checkout hook failed.
      const hook = path.join(web, ".git", "hooks", "post-checkout");
      yield* fileSystem.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fileSystem.chmod(hook, 0o755);

      yield* taskFolders.addRepository({ threadId, repositoryPath: web }).pipe(Effect.flip);
      assert.equal(yield* fileSystem.readLink(path.join(root, "tools", "web")), web);
      assert.equal(yield* worktreeCount(web), 1);
      assert.notInclude(yield* run(web, "branch", "--list", "feature"), "feature");
    }),
  ),
);

it.live("keeps a repository git will not remove and removes the rest", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, repository, worktreeCount } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* fileSystem.writeFileString(path.join(shop, "AGENTS.md"), "rules\n");
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web);
      const { taskFolder } = yield* create("feature");
      const root = taskFolder.root;
      yield* fileSystem.writeFileString(path.join(root, "api", "README.md"), "uncommitted\n");

      const first = yield* taskFolders.remove({
        root,
        force: false,
        forget: true,
        projectCommands: "permitted",
      });

      assert.deepEqual(first.removed, [path.join(root, "web")]);
      assert.deepEqual(
        first.kept.map((entry) => entry.path),
        [path.join(root, "api")],
      );
      assert.equal(
        yield* fileSystem.readFileString(path.join(root, "api", "README.md")),
        "uncommitted\n",
      );
      assert.equal(yield* worktreeCount(web), 1);
      // The folder stays, so the files it shares with the project stay reachable in it.
      assert.equal(
        yield* fileSystem.readLink(path.join(root, "AGENTS.md")),
        path.join(shop, "AGENTS.md"),
      );
      // The record now lists only what is still on disk.
      assert.deepEqual(
        (yield* taskFolders.find(root))?.repositories.map((entry) => entry.repositoryPath),
        [api],
      );

      const second = yield* taskFolders.remove({
        root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });

      assert.deepEqual(second.kept, []);
      assert.isFalse(yield* fileSystem.exists(root));
      assert.isNull(yield* taskFolders.find(root));
      assert.equal(yield* worktreeCount(api), 1);
      // Links went; what they pointed at did not.
      assert.equal(yield* fileSystem.readFileString(path.join(shop, "AGENTS.md")), "rules\n");
    }),
  ),
);

// Windows can still hold a fresh worktree directory open for a moment after git leaves it.
const removeOnceReleased = (target: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.remove(target, { recursive: true }).pipe(
      Effect.retry({
        while: (error) => error.reason._tag === "Busy" || error.reason._tag === "DirectoryNotEmpty",
        // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the OS releases the handle on its own schedule; no event marks it.
        schedule: Schedule.spaced("200 millis"),
        times: 25,
      }),
    );
  });

it.live("restores a recorded repository the project stopped tracking as its worktree", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository, isLink } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      state.workspaceRoot = shop;
      const { taskFolder } = yield* create("feature");
      const root = taskFolder.root;

      yield* removeOnceReleased(root);
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["web"] }),
      );
      yield* (yield* TaskFolders.TaskFolders).restore({
        taskFolder,
        branch: "feature",
        projectCommands: "permitted",
        recreate: ({ repositoryPath, worktreePath }) =>
          run(repositoryPath, "worktree", "prune").pipe(
            Effect.andThen(run(repositoryPath, "worktree", "add", "-q", worktreePath, "feature")),
          ),
      });

      // A link there would be the original checkout, on its own branch.
      for (const repositoryPath of [api, web]) {
        const worktree = path.join(root, path.basename(repositoryPath));
        assert.isFalse(yield* isLink(worktree));
        assert.equal(yield* run(worktree, "symbolic-ref", "--short", "HEAD"), "feature");
      }
      assert.isTrue(yield* isLink(path.join(root, "t3.json")));
    }),
  ),
);

it.live(
  "names a nested checkout whose parent folder cannot be made, and leaves its record alone",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository } = yield* fixture;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/packages/api");
        state.workspaceRoot = shop;
        const { taskFolder } = yield* create("feature");
        const packages = path.join(taskFolder.root, "packages");

        yield* removeOnceReleased(packages);
        yield* fileSystem.writeFileString(packages, "not a folder\n");
        const failed = yield* (yield* TaskFolders.TaskFolders)
          .restore({
            taskFolder,
            branch: "feature",
            projectCommands: "permitted",
            recreate: () => Effect.die("nothing is checked out without a folder for it"),
          })
          .pipe(Effect.flip);

        assert.include(TaskFolders.taskFolderRefusal(failed), path.join(packages, "api"));
        assert.include(yield* run(api, "worktree", "list", "--porcelain"), "refs/heads/feature");
      }),
    ),
);

it.live("resumes once an excluded dependency's worktree is replaced by a clone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository } = yield* fixture;
      const project = yield* repository("phoenix");
      const dependency = yield* repository("phoenix/deps/heroicons");
      state.workspaceRoot = project;
      const { taskFolder } = yield* create("feature");
      const clone = path.join(taskFolder.projectPath, "deps", "heroicons");
      yield* removeOnceReleased(clone);
      yield* run(taskFolder.projectPath, "clone", "-q", "--local", dependency, clone);
      yield* fileSystem.writeFileString(
        path.join(project, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["deps"] }),
      );
      const taskFolders = yield* TaskFolders.TaskFolders;
      const restore = taskFolders.restore({
        taskFolder,
        branch: "feature",
        projectCommands: "permitted",
        recreate: () => Effect.die("nothing is missing"),
      });

      // Tracked by hand, the clone is still not the thread's worktree.
      state.trackedFolders = tracked(dependency);
      assert.include((yield* Effect.flip(restore)).detail, "is not a worktree of");

      state.trackedFolders = [];
      yield* restore;
      assert.equal(yield* run(clone, "rev-parse", "--git-dir"), ".git");
      assert.deepEqual((yield* taskFolders.find(taskFolder.root))?.repositories, []);
    }),
  ),
);

// A project whose `t3.json` lays its own folder out, with a marker file per command that ran.
const layoutProject = Effect.gen(function* () {
  const { fileSystem, path, tmp, run, repository } = yield* fixture;
  const project = yield* repository("project");
  const ran = (name: string) => fileSystem.exists(path.join(tmp, name));
  const writeLayout = (create: string, remove: string) =>
    fileSystem.writeFileString(
      path.join(project, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          // Restore runs it again, when the branch is already there.
          create: inSh(
            `touch "${path.join(tmp, create)}" && (git worktree add -q "$T3_WORKTREE_PROJECT_PATH" "$T3_WORKTREE_BRANCH" 2>/dev/null || git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH")`,
          ),
          remove: inSh(`touch "${path.join(tmp, remove)}"`),
        },
      }),
    );
  const createFor = (
    branch: string,
    projectCommands: TaskFolders.ProjectCommandsNow = "permitted",
  ) =>
    Effect.flatMap(TaskFolders.TaskFolders, (taskFolders) =>
      taskFolders.createForProjectFolder(
        { cwd: project, refName: "main", newRefName: branch, path: null },
        { projectCommands },
      ),
    );
  const approved = Effect.flatMap(TaskFolders.TaskFolders, (taskFolders) =>
    taskFolders
      .layoutCommands(projectId)
      .pipe(Effect.map(({ commands }) => commands.map((command) => command.approved))),
  );
  return { fileSystem, path, run, project, ran, writeLayout, createFor, approved };
});

it.live("keeps a detached layout checkout while its thread's branch is in use elsewhere", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, run, project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create", "remove");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const created = yield* createFor("task");
      const taskFolder = (yield* taskFolders.find(created!.worktree.path))!;
      const { root, projectPath } = taskFolder;
      yield* run(projectPath, "switch", "--detach");
      yield* run(project, "switch", "task");
      const cleanup = taskFolders.remove({
        root,
        force: false,
        forget: false,
        resumeBranch: "task",
        projectCommands: "permitted",
      });

      const { kept } = yield* cleanup;
      assert.deepEqual(
        kept.map((entry) => entry.path),
        [projectPath],
      );
      assert.isFalse(yield* ran("remove"));
      assert.isTrue(yield* fileSystem.exists(projectPath));

      yield* run(project, "switch", "main");
      assert.deepEqual((yield* cleanup).kept, []);
      assert.isTrue(yield* ran("remove"));
      assert.isFalse(yield* fileSystem.exists(projectPath));
      yield* taskFolders.restore({
        taskFolder,
        branch: "task",
        projectCommands: "permitted",
        recreate: () => Effect.die("the layout command rebuilds the folder"),
      });
      assert.equal(yield* run(projectPath, "symbolic-ref", "--short", "HEAD"), "task");
    }),
  ),
);

it.live("keeps every layout checkout while a sibling's thread branch is in use elsewhere", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository } = yield* fixture;
      const ctx = yield* repository("x/ctx");
      const app = yield* repository("x/app");
      state.workspaceRoot = ctx;
      state.trackedFolders = tracked(app);
      const { taskFolder } = yield* create("feature", [{ path: app }]);
      const { root, projectPath } = taskFolder;
      const sibling = taskFolder.repositories[0]!.worktreePath;
      yield* fileSystem.writeFileString(
        path.join(ctx, "t3.json"),
        JSON.stringify({ worktreeLayout: { create: "true" } }),
      );
      yield* run(sibling, "switch", "--detach");
      yield* run(app, "switch", "feature");
      const cleanup = (yield* TaskFolders.TaskFolders).remove({
        root,
        force: false,
        forget: false,
        resumeBranch: "feature",
        projectCommands: "permitted",
      });

      const { removed, kept } = yield* cleanup;
      assert.deepEqual(removed, []);
      assert.deepEqual(
        kept.map((entry) => entry.path),
        [sibling],
      );
      assert.isTrue(yield* fileSystem.exists(projectPath));
      assert.isTrue(yield* fileSystem.exists(sibling));

      yield* run(app, "switch", "main");
      assert.deepEqual((yield* cleanup).kept, []);
      assert.isFalse(yield* fileSystem.exists(projectPath));
      assert.isFalse(yield* fileSystem.exists(sibling));
    }),
  ),
);

it.live("runs a project's layout command only once its exact text is approved", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { run, project, ran, writeLayout, createFor, approved } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;

      const unapproved = yield* createFor("one").pipe(Effect.flip);
      assert.include(unapproved.detail, "nobody has approved as it is written now");
      assert.include(unapproved.detail, "Worktree layout in the project's settings");
      assert.isFalse(yield* ran("create-1"));
      assert.equal(yield* run(project, "branch", "--list", "one"), "");
      assert.deepEqual(yield* approved, [false, false]);

      yield* approveLayoutCommands;
      assert.deepEqual(yield* approved, [true, true]);
      assert.isNotNull(yield* createFor("one"));
      assert.isTrue(yield* ran("create-1"));

      // New text is a new command: the approval of the old one does not carry over.
      yield* writeLayout("create-2", "remove-2");
      assert.deepEqual(yield* approved, [false, false]);
      const changed = yield* createFor("two").pipe(Effect.flip);
      assert.include(changed.detail, "nobody has approved as it is written now");
      assert.isFalse(yield* ran("create-2"));

      // The old text coming back is the approved text again.
      yield* writeLayout("create-1", "remove-1");
      assert.deepEqual(yield* approved, [true, true]);
    }),
  ),
);

it.live("removes and restores a thread folder without layout commands nobody approved", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, run, project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      const kept = yield* createFor("kept");
      const gone = yield* createFor("gone");
      const taskFolders = yield* TaskFolders.TaskFolders;
      const keptFolder = (yield* taskFolders.find(kept!.worktree.path))!;
      yield* writeLayout("create-2", "remove-2");

      // A missing checkout comes back plain.
      yield* removeOnceReleased(kept!.worktree.path);
      yield* run(project, "worktree", "prune");
      yield* taskFolders.restore({
        taskFolder: keptFolder,
        branch: "kept",
        projectCommands: "permitted",
        recreate: (checkout) =>
          run(checkout.repositoryPath, "worktree", "add", "-q", checkout.worktreePath, "kept"),
      });
      assert.isFalse(yield* ran("create-2"));
      assert.equal(yield* run(kept!.worktree.path, "symbolic-ref", "--short", "HEAD"), "kept");

      // The folder goes, its checkouts with it, and the project's teardown stays unrun.
      yield* taskFolders.removeWorktree({
        cwd: project,
        path: gone!.worktree.path,
        force: true,
        projectCommands: "permitted",
      });
      assert.isFalse(yield* ran("remove-1"));
      assert.isFalse(yield* ran("remove-2"));
      assert.isFalse(yield* fileSystem.exists(gone!.worktree.path));

      // Approved as written now, both run again.
      yield* approveLayoutCommands;
      yield* removeOnceReleased(kept!.worktree.path);
      yield* run(project, "worktree", "prune");
      yield* taskFolders.restore({
        taskFolder: keptFolder,
        branch: "kept",
        projectCommands: "permitted",
        recreate: () => Effect.die("the layout command rebuilds the folder"),
      });
      assert.isTrue(yield* ran("create-2"));
      yield* taskFolders.remove({
        root: keptFolder.root,
        force: true,
        forget: true,
        projectCommands: "permitted",
      });
      assert.isTrue(yield* ran("remove-2"));
    }),
  ),
);

it.live("leaves an approved layout command unrun for an agent below Full access", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;

      const refused = yield* createFor("one", "agent-below-full-access").pipe(Effect.flip);
      assert.include(refused.detail, "only have run from a thread in Full access");
      assert.isFalse(yield* ran("create-1"));
    }),
  ),
);

it.live(
  "leaves the remove command unrun for a folder whose create command never started, when its record outlives the failed creation",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { project, ran, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const store = yield* TaskFolderStore.TaskFolderStore;

        state.onForget = Effect.fail(
          new TaskFolderError({ operation: "read", detail: "Could not read task folders." }),
        );
        yield* createFor("one", "agent-below-full-access").pipe(Effect.flip);
        delete state.onForget;
        const [left] = yield* store.list;
        assert.isDefined(left);

        // Whoever cleans up after the failed creation may run the project's commands by now.
        yield* taskFolders.remove({
          root: left!.root,
          force: true,
          forget: true,
          projectCommands: "permitted",
        });
        assert.isFalse(yield* ran("remove-1"));
        assert.isFalse(yield* ran("create-1"));
      }),
    ),
);

it.live("keeps a branch that was already there when an incomplete rollback is retried", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, tmp, run, repository } = yield* fixture;
      const shop = path.join(tmp, "shop");
      const api = yield* repository("shop/api");
      const web = yield* repository("shop/web");
      yield* run(web, "branch", "feature");
      // Git refuses to remove a locked worktree, so the rollback leaves this checkout behind.
      yield* fileSystem.writeFileString(
        path.join(shop, "t3.json"),
        JSON.stringify({
          worktreeLayout: {
            create: inSh(
              'mkdir -p "$T3_WORKTREE_PROJECT_PATH" && git -C "$T3_PROJECT_ROOT/web" worktree add -q "$T3_WORKTREE_PROJECT_PATH/web" "$T3_WORKTREE_BRANCH" && git -C "$T3_PROJECT_ROOT/web" worktree lock "$T3_WORKTREE_PROJECT_PATH/web" && exit 1',
            ),
          },
        }),
      );
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(api, web);
      yield* approveLayoutCommands;
      yield* create("feature", [{ path: api }]).pipe(Effect.flip);
      const [left] = yield* (yield* TaskFolderStore.TaskFolderStore).list;
      assert.deepEqual(
        left?.repositories.map((entry) => entry.repositoryPath),
        [web],
      );
      yield* run(web, "worktree", "unlock", left!.repositories[0]!.worktreePath);

      const { kept } = yield* (yield* TaskFolders.TaskFolders).remove({
        root: left!.root,
        force: true,
        forget: true,
        deleteBranch: "feature",
        projectCommands: "permitted",
      });

      assert.deepEqual(kept, []);
      assert.isFalse(yield* fileSystem.exists(left!.root));
      assert.equal(
        yield* run(web, "branch", "--list", "--format=%(refname:short)", "feature"),
        "feature",
      );
    }),
  ),
);

/**
 * The first request's command holds the project's turn; `second` is cleared when it asks, then
 * waits, and `meanwhile` runs during that wait. The second request's outcome.
 */
const afterWaitingItsTurn = <A, E, R, E1, E2, R2>(
  state: TaskFoldersTestState,
  first: Effect.Effect<unknown, E1, R>,
  second: Effect.Effect<A, E, R>,
  meanwhile: Effect.Effect<unknown, E2, R2>,
) =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const approvalRead = yield* Queue.unbounded<void>();
    const finish = yield* Deferred.make<void>();
    state.onLayoutCommand = Queue.offer(started, undefined).pipe(
      Effect.andThen(Deferred.await(finish)),
    );
    state.onApprovalRead = Queue.offer(approvalRead, undefined);

    const holding = yield* first.pipe(Effect.forkScoped);
    yield* Queue.take(started);
    yield* Queue.clear(approvalRead);
    const waiting = yield* second.pipe(Effect.forkScoped);
    yield* Queue.take(approvalRead);
    yield* meanwhile;
    yield* Deferred.succeed(finish, undefined);

    assert.isNotNull(yield* Fiber.join(holding));
    return yield* Fiber.await(waiting);
  });

it.live("keeps a task folder when a thread attaches while manual teardown waits", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create", "remove");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      const worktreePath = (yield* createFor("pending"))!.worktree.path;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const checked = yield* Deferred.make<void>();
      state.onWorktreePathsRead = Deferred.succeed(checked, undefined).pipe(Effect.asVoid);
      const removal = yield* afterWaitingItsTurn(
        state,
        createFor("holding"),
        taskFolders.removeWorktree({
          cwd: project,
          path: worktreePath,
          force: true,
          projectCommands: "permitted",
        }),
        Effect.gen(function* () {
          yield* Deferred.await(checked);
          yield* projections.apply(
            threadCreatedEvent(
              "attached",
              makeThread(threadId, yield* DateTime.now, { worktreePath }),
            ),
          );
        }),
      );
      assert.isFalse(yield* ran("remove"));
      assert.isTrue(yield* fileSystem.exists(worktreePath));
      assert.include((yield* Effect.flip(removal)).message, "still used by a thread");
    }),
  ),
);

it.live(
  "leaves a layout command unrun when its approval is withdrawn while it waits its turn",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { run, project, ran, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;

        const second = yield* afterWaitingItsTurn(
          state,
          createFor("one"),
          createFor("two"),
          revokeCreateCommand,
        );

        const refused = yield* Effect.flip(second);
        assert.include(refused.detail, "nobody has approved as it is written now");
        // Only the first one's command ran: the second made no branch.
        assert.equal(yield* run(project, "branch", "--list", "two"), "");
        // Nothing was laid out for the second, so the project's teardown has nothing to undo.
        assert.isFalse(yield* ran("remove-1"));
      }),
    ),
);

it.live(
  "leaves a layout command unrun when the thread that asked leaves Full access while it waits its turn",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { run, project, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;
        let asker: TaskFolders.ProjectCommands = "permitted";

        const second = yield* afterWaitingItsTurn(
          state,
          createFor("one"),
          createFor(
            "two",
            Effect.sync(() => asker),
          ),
          Effect.sync(() => {
            asker = "agent-below-full-access";
          }),
        );

        const refused = yield* Effect.flip(second);
        assert.include(refused.detail, "only have run from a thread in Full access");
        assert.equal(yield* run(project, "branch", "--list", "two"), "");
      }),
    ),
);

it.live(
  "keeps a branch that appeared while a layout command waited its turn when the command fails",
  () =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, run, project, createFor } = yield* layoutProject;
        // Lays out the first request's folder and fails for any other branch.
        yield* fileSystem.writeFileString(
          path.join(project, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: inSh(
                `[ "$T3_WORKTREE_BRANCH" = one ] && git worktree add -q -b one "$T3_WORKTREE_PROJECT_PATH"`,
              ),
            },
          }),
        );
        state.workspaceRoot = project;
        yield* approveLayoutCommands;

        const second = yield* afterWaitingItsTurn(
          state,
          createFor("one"),
          createFor("two"),
          run(project, "branch", "two"),
        );

        const failed = yield* Effect.flip(second);
        assert.include(failed.detail, "worktree layout command failed");
        assert.include(yield* run(project, "branch", "--list", "two"), "two");
      }),
    ),
);

it.live.each([
  { change: "its approval is withdrawn", detail: "nobody has approved as it is written now" },
  {
    change: "the thread that asked leaves Full access",
    detail: "only have run from a thread in Full access",
  },
])("leaves a layout command unrun when $change while its branches are listed", ({ detail }) =>
  withState((state) =>
    Effect.gen(function* () {
      const { run, project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create-1", "remove-1");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      let asker: TaskFolders.ProjectCommands = "permitted";
      const change = detail.includes("Full access")
        ? Effect.sync(() => {
            asker = "agent-below-full-access";
          })
        : revokeCreateCommand.pipe(Effect.orDie);
      const writes = yield* Effect.context<Effect.Services<typeof revokeCreateCommand>>();
      // The second listing is the one made when the command's turn has come.
      let listings = 0;
      state.onBranchListing = Effect.suspend(() =>
        ++listings === 2 ? change.pipe(Effect.provide(writes)) : Effect.void,
      );

      const refused = yield* createFor(
        "one",
        Effect.sync(() => asker),
      ).pipe(Effect.flip);

      assert.equal(listings, 2);
      assert.include(refused.detail, detail);
      assert.isFalse(yield* ran("create-1"));
      // Nothing was laid out, so the project's teardown has nothing to undo.
      assert.isFalse(yield* ran("remove-1"));
      assert.equal(yield* run(project, "branch", "--list", "one"), "");
    }),
  ),
);

it.live("leaves an approved layout command unrun when policy turns layout commands off", () =>
  withState(
    (state) =>
      Effect.gen(function* () {
        const { project, ran, writeLayout, createFor } = yield* layoutProject;
        yield* writeLayout("create-1", "remove-1");
        state.workspaceRoot = project;
        yield* approveLayoutCommands;

        const refused = yield* createFor("one").pipe(Effect.flip);
        assert.include(
          refused.detail,
          "Example Corp's policy does not allow project worktree layout commands.",
        );
        assert.isFalse(yield* ran("create-1"));
      }),
    {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { worktreeLayoutCommands: false },
    },
  ),
);

it.live("finds a thread that stores a symlink alias of the worktree", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fileSystem.makeTempDirectoryScoped();
    const worktree = path.join(tmp, "feature");
    const alias = path.join(tmp, "feature-alias");
    yield* fileSystem.makeDirectory(worktree);
    yield* fileSystem.symlink(worktree, alias);

    const threadIds = yield* TaskFolders.findWorktreeThreadIds(
      [{ threadId, worktreePath: alias }],
      worktree,
    );

    assert.deepEqual(threadIds, [threadId]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const localWork = [
  { name: "nothing", expected: null, change: [] },
  { name: "an edited file", expected: /uncommitted changes \(1 file\)/, change: ["edit"] },
  { name: "a new file", expected: /uncommitted changes \(1 file\)/, change: ["new"] },
  { name: "an ignored file", expected: /files Git ignores \(\.env\)/, change: ["ignored"] },
  { name: "installed packages", expected: null, change: ["packages"] },
  {
    name: "installed packages Git ignores one by one",
    expected: null,
    change: ["packages"],
    ignore: "node_modules/*\n!node_modules/.keep\n",
  },
  { name: "too many files to list", expected: /too many changed files/, change: ["many"] },
  { name: "a broken Git link", expected: /could not be checked/, change: ["broken"] },
  { name: "a commit", expected: /commits that are on no other branch/, change: ["commit"] },
] as const;

it.live.each(localWork)("sees whether removing a checkout with $name loses work", (testCase) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  return Effect.gen(function* () {
    const { fileSystem, path, run, repository, tmp } = yield* fixture;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const shop = yield* repository("shop");
    yield* fileSystem.writeFileString(
      path.join(shop, ".gitignore"),
      "ignore" in testCase ? testCase.ignore : "node_modules\n.env\n",
    );
    yield* run(shop, "add", ".");
    yield* run(shop, "commit", "-m", "ignore");
    const worktreePath = path.join(tmp, "checkout");
    yield* run(shop, "worktree", "add", "-q", "-b", "feature/new", worktreePath);
    const write = (file: string) => fileSystem.writeFileString(path.join(worktreePath, file), "x");
    for (const change of testCase.change) {
      if (change === "edit") yield* write("README.md");
      if (change === "new") yield* write("notes.md");
      if (change === "ignored") yield* write(".env");
      if (change === "packages") {
        yield* fileSystem.makeDirectory(path.join(worktreePath, "node_modules/lib"), {
          recursive: true,
        });
        yield* write("node_modules/lib/index.js");
      }
      if (change === "many") {
        // Past the 64 KiB of status output that is read.
        yield* Effect.forEach(
          Array.from({ length: 700 }, (_, index) => `${index}`.padStart(100, "n")),
          write,
          { discard: true },
        );
      }
      if (change === "broken") {
        // Git hides this file on Windows, where a hidden file cannot be overwritten.
        yield* fileSystem.remove(path.join(worktreePath, ".git"));
        yield* write(".git");
      }
      if (change === "commit") {
        yield* run(worktreePath, "commit", "--allow-empty", "-m", "work");
      }
    }
    const work = yield* taskFolders.checkoutWork(
      { repositoryPath: shop, worktreePath },
      "feature/new",
    );
    if (testCase.expected === null) assert.isNull(work);
    else assert.match(work ?? "", testCase.expected);
    // A branch that stays keeps its commits.
    if (testCase.name === "a commit") {
      assert.isNull(
        yield* taskFolders.checkoutWork({ repositoryPath: shop, worktreePath }, undefined),
      );
    }
  }).pipe(Effect.provide(layerFor(state)), Effect.scoped);
});

const submoduleWork = [
  { name: "nothing", expected: null, write: [], gitmodules: true },
  {
    name: "an ignored file",
    expected: /files Git ignores \(vendor\/lib\/\.env\)/,
    write: ["vendor/lib/.env"],
    gitmodules: true,
  },
  {
    name: "an ignored file and no .gitmodules entry",
    expected: /files Git ignores \(vendor\/lib\/\.env\)/,
    write: ["vendor/lib/.env"],
    gitmodules: false,
  },
  {
    name: "an ignored file in its own submodule",
    expected: /files Git ignores \(vendor\/lib\/deps\/inner\/\.env\)/,
    write: ["vendor/lib/deps/inner/.env"],
    gitmodules: true,
    inner: true,
  },
  {
    name: "installed packages",
    expected: null,
    write: ["vendor/lib/node_modules/dep/index.js"],
    gitmodules: true,
  },
  {
    name: "a file in a folder never checked out",
    expected: /files Git cannot see \(vendor\/lib\/\.env\)/,
    write: ["vendor/lib/.env"],
    gitmodules: true,
    empty: true,
  },
] as const;

it.live.each(submoduleWork)("looks inside a submodule with $name", (testCase) =>
  withState(() =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository, tmp } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const lib = yield* repository("lib");
      yield* fileSystem.writeFileString(path.join(lib, ".gitignore"), ".env\nnode_modules\n");
      yield* run(lib, "add", ".");
      yield* run(lib, "commit", "-m", "ignore");
      const inner = "inner" in testCase ? yield* repository("inner") : undefined;
      if (inner !== undefined) {
        yield* fileSystem.writeFileString(path.join(inner, ".gitignore"), ".env\n");
        yield* run(inner, "add", ".");
        yield* run(inner, "commit", "-m", "ignore");
        yield* run(
          lib,
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          inner,
          "deps/inner",
        );
        yield* run(lib, "commit", "-m", "inner");
      }
      const shop = yield* repository("shop");
      yield* run(shop, "-c", "protocol.file.allow=always", "submodule", "add", lib, "vendor/lib");
      if (!testCase.gitmodules) yield* run(shop, "rm", "-q", "-f", ".gitmodules");
      yield* run(shop, "commit", "-m", "submodule");
      const worktreePath = path.join(tmp, "checkout");
      yield* run(shop, "worktree", "add", "-q", "-b", "feature/new", worktreePath);
      if (!("empty" in testCase)) {
        yield* run(path.join(worktreePath, "vendor"), "clone", "-q", lib, "lib");
        if (inner !== undefined) {
          yield* run(path.join(worktreePath, "vendor/lib/deps"), "clone", "-q", inner, "inner");
        }
      }
      for (const file of testCase.write) {
        const target = path.join(worktreePath, file);
        yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true });
        yield* fileSystem.writeFileString(target, "x");
      }
      const work = yield* taskFolders.checkoutWork(
        { repositoryPath: shop, worktreePath },
        "feature/new",
      );
      if (testCase.expected === null) assert.isNull(work);
      else assert.match(work ?? "", testCase.expected);
    }),
  ),
);

it.live("keeps the branch of a checkout whose folder is gone while only it holds commits", () =>
  withState(() =>
    Effect.gen(function* () {
      const { path, run, repository, tmp } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = yield* repository("shop");
      const worktreePath = path.join(tmp, "checkout");
      const checkout = { repositoryPath: shop, worktreePath };
      yield* run(shop, "worktree", "add", "-q", "-b", "feature/new", worktreePath);
      yield* run(worktreePath, "commit", "--allow-empty", "-m", "work");
      yield* removeOnceReleased(worktreePath);

      assert.match(
        (yield* taskFolders.checkoutWork(checkout, "feature/new")) ?? "",
        /commits that are on no other branch/,
      );
      // A branch that stays keeps its commits, and one already deleted has none to lose.
      assert.isNull(yield* taskFolders.checkoutWork(checkout, undefined));
      assert.isNull(yield* taskFolders.checkoutWork(checkout, "feature/absent"));
      yield* run(shop, "branch", "copy", "feature/new");
      assert.isNull(yield* taskFolders.checkoutWork(checkout, "feature/new"));
    }),
  ),
);

it.live.each([{ keepLocalWork: false }, { keepLocalWork: true }])(
  "keeps a checkout moved to a drive that is away, and what it staged (keepLocalWork: $keepLocalWork)",
  ({ keepLocalWork }) =>
    withState((state) =>
      Effect.gen(function* () {
        const { fileSystem, path, tmp, run, repository, worktreeCount } = yield* fixture;
        const shop = path.join(tmp, "shop");
        const api = yield* repository("shop/api");
        state.workspaceRoot = shop;
        state.trackedFolders = tracked(api);
        const { taskFolder } = yield* create("feature");
        const drive = path.join(tmp, "drive");
        const moved = path.join(drive, "moved");
        yield* fileSystem.makeDirectory(drive);
        // Windows refuses to move a folder while a virus scan still holds one of its new files.
        yield* run(api, "worktree", "move", path.join(taskFolder.root, "api"), moved).pipe(
          Effect.retry({ times: 20 }),
        );
        yield* fileSystem.writeFileString(path.join(moved, "staged.txt"), "staged");
        yield* run(moved, "add", "staged.txt");
        yield* fileSystem.rename(drive, `${drive}-away`);

        const taskFolders = yield* TaskFolders.TaskFolders;
        yield* taskFolders.remove({
          root: taskFolder.root,
          force: true,
          forget: true,
          keepLocalWork,
          deleteBranch: "feature",
          projectCommands: "permitted",
        });

        assert.isFalse(yield* fileSystem.exists(taskFolder.root));
        assert.equal(yield* worktreeCount(api), 2);
        yield* fileSystem.rename(`${drive}-away`, drive);
        assert.equal(yield* run(moved, "status", "--porcelain"), "A  staged.txt");
      }),
    ),
);

it.live("does not take a checkout it cannot look at for one that is gone", () =>
  withState(() =>
    Effect.gen(function* () {
      const { fileSystem, path, repository, tmp } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = yield* repository("shop");
      const closed = path.join(tmp, "closed");
      yield* fileSystem.makeDirectory(closed);
      yield* Effect.acquireRelease(fileSystem.chmod(closed, 0o000), () =>
        fileSystem.chmod(closed, 0o700).pipe(Effect.orDie),
      );
      const worktreePath = path.join(closed, "checkout");
      // Windows ignores the mode, and root reads through it: nothing to see there.
      if (Exit.isSuccess(yield* Effect.exit(fileSystem.exists(worktreePath)))) return;
      const work = yield* taskFolders.checkoutWork(
        { repositoryPath: shop, worktreePath },
        undefined,
      );
      assert.match(work ?? "", /could not be checked/);
    }),
  ),
);

it.live("removes an untouched folder of nested checkouts, and none of one that holds work", () => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  return Effect.gen(function* () {
    const { fileSystem, path, run, repository } = yield* fixture;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const shop = yield* repository("shop");
    // Untracked in the project's own repository, one of them below a plain folder.
    const nested = [yield* repository("shop/api"), yield* repository("shop/packages/web")];
    state.workspaceRoot = shop;
    state.trackedFolders = nested.map((folder) => ({ path: folder, name: path.basename(folder) }));
    const plan = yield* taskFolders.plan({ projectId });
    const create = (branch: string) =>
      taskFolders.create({
        plan: plan!,
        branch,
        projectStart: { refName: "main", baseRefName: "main" },
        startFromOrigin: false,
        projectCommands: "permitted",
      });
    const remove = (root: string, deleteBranch: string) =>
      taskFolders.remove({
        root,
        force: true,
        forget: true,
        projectCommands: "permitted",
        deleteBranch,
        keepLocalWork: true,
      });

    const untouched = yield* create("feature/untouched");
    assert.equal(untouched.taskFolder.repositories.length, 2);
    assert.deepEqual((yield* remove(untouched.taskFolder.root, untouched.branch)).kept, []);
    assert.isFalse(yield* fileSystem.exists(untouched.taskFolder.root));

    for (const file of ["packages/notes.md", "packages/web/README.md"]) {
      const { taskFolder, branch } = yield* create(`feature/${path.basename(file)}`);
      const edited = path.join(taskFolder.projectPath, file);
      yield* fileSystem.writeFileString(edited, "work");
      const result = yield* remove(taskFolder.root, branch);
      assert.deepEqual(result.removed, []);
      assert.equal(result.kept.length, 1);
      assert.equal(yield* fileSystem.readFileString(edited), "work");
      for (const { worktreePath } of taskFolder.repositories) {
        assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "README.md")));
      }
    }

    // A gitlink staged in the project's checkout is that checkout's change, not the nested one's.
    const { taskFolder, branch } = yield* create("feature/staged");
    yield* run(taskFolder.projectPath, "add", "packages/web");
    const result = yield* remove(taskFolder.root, branch);
    assert.deepEqual(result.removed, []);
    assert.match(result.kept[0]?.reason ?? "", /uncommitted changes \(1 file\)/);
    assert.include(
      yield* run(taskFolder.projectPath, "diff", "--cached", "--name-only"),
      "packages/web",
    );
  }).pipe(Effect.provide(layerFor(state)), Effect.scoped);
});

it.live("treats only an emptied place of a recorded nested checkout as gone", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository, tmp } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const shop = yield* repository("shop");
      const web = yield* repository("shop/packages/web");
      state.workspaceRoot = shop;
      state.trackedFolders = tracked(web);
      const plan = yield* taskFolders.plan({ projectId });
      const setup = Effect.fnUntraced(function* (branch: string) {
        const { taskFolder } = yield* taskFolders.create({
          plan: plan!,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const nested = taskFolder.repositories[0]!.worktreePath;
        yield* run(web, "worktree", "remove", "--force", nested);
        const remove = (keepLocalWork: boolean) =>
          taskFolders.remove({
            root: taskFolder.root,
            force: false,
            forget: true,
            projectCommands: "permitted",
            deleteBranch: branch,
            ...(keepLocalWork ? { keepLocalWork } : {}),
          });
        return { taskFolder, nested, remove };
      });

      for (const keepLocalWork of [false, true]) {
        const { taskFolder, nested, remove } = yield* setup(`feature/empty-${keepLocalWork}`);
        yield* fileSystem.makeDirectory(nested, { recursive: true });
        assert.deepEqual((yield* remove(keepLocalWork)).kept, []);
        assert.isFalse(yield* fileSystem.exists(taskFolder.root));
      }

      const file = yield* setup("feature/file");
      yield* fileSystem.makeDirectory(file.nested, { recursive: true });
      yield* fileSystem.writeFileString(path.join(file.nested, "draft.txt"), "work");
      assert.isNotEmpty((yield* file.remove(false)).kept);
      assert.equal(yield* fileSystem.readFileString(path.join(file.nested, "draft.txt")), "work");

      const elsewhere = path.join(tmp, "elsewhere");
      yield* fileSystem.makeDirectory(path.join(elsewhere, "web"), { recursive: true });
      const link = yield* setup("feature/link");
      yield* fileSystem.makeDirectory(path.dirname(link.nested), { recursive: true });
      yield* fileSystem.symlink(path.join(elsewhere, "web"), link.nested);
      assert.isNotEmpty((yield* link.remove(false)).kept);
      assert.equal(yield* fileSystem.readLink(link.nested), path.join(elsewhere, "web"));

      const above = yield* setup("feature/link-above");
      yield* fileSystem.remove(path.dirname(above.nested), { recursive: true, force: true });
      yield* fileSystem.symlink(elsewhere, path.dirname(above.nested));
      assert.isNotEmpty((yield* above.remove(false)).kept);
      assert.isTrue(yield* fileSystem.exists(path.join(elsewhere, "web")));

      const unrecorded = yield* setup("feature/unrecorded");
      const other = path.join(unrecorded.taskFolder.projectPath, "other");
      yield* fileSystem.makeDirectory(other);
      yield* fileSystem.writeFileString(
        path.join(unrecorded.taskFolder.projectPath, "README.md"),
        "work",
      );
      yield* fileSystem.makeDirectory(unrecorded.nested, { recursive: true });
      assert.isNotEmpty((yield* unrecorded.remove(false)).kept);
      assert.isTrue(yield* fileSystem.exists(other));
      assert.isFalse(yield* fileSystem.exists(unrecorded.nested));
    }),
  ),
);

it.live("removes an untouched folder whose record spells a checkout in another case", () => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  // The service runs as on Windows. Git stays native.
  const layerOnWindows = Layer.fresh(layerTaskFoldersWithGit(state)).pipe(
    Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
    Layer.provideMerge(layerFor(state)),
  );
  return Effect.gen(function* () {
    const { fileSystem, path, repository } = yield* fixture;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const store = yield* TaskFolderStore.TaskFolderStore;
    const shop = yield* repository("shop");
    const web = yield* repository("shop/packages/web");
    state.workspaceRoot = shop;
    state.trackedFolders = tracked(web);
    const plan = yield* taskFolders.plan({ projectId });
    const { taskFolder, branch } = yield* taskFolders.create({
      plan: plan!,
      branch: "feature/case",
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    });
    const respelled = path.join(taskFolder.projectPath, "packages", "WEB");
    // A file system that tells case apart needs the second spelling made.
    if (!(yield* fileSystem.exists(respelled))) yield* fileSystem.symlink("web", respelled);
    yield* store.put({
      ...taskFolder,
      repositories: taskFolder.repositories.map((entry) => ({
        ...entry,
        worktreePath: respelled,
      })),
    });

    const { kept } = yield* taskFolders.remove({
      root: taskFolder.root,
      force: true,
      forget: true,
      projectCommands: "permitted",
      deleteBranch: branch,
      keepLocalWork: true,
    });
    assert.deepEqual(kept, []);
    assert.isFalse(yield* fileSystem.exists(taskFolder.root));
  }).pipe(Effect.provide(layerOnWindows), Effect.scoped);
});

it.live("keeps a checkout edited while its removal waits for a layout command's turn", () =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, project, ran, writeLayout, createFor } = yield* layoutProject;
      yield* writeLayout("create", "remove");
      state.workspaceRoot = project;
      yield* approveLayoutCommands;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const worktreePath = (yield* createFor("pending"))!.worktree.path;
      const { root } = (yield* taskFolders.find(worktreePath))!;
      const edited = path.join(worktreePath, "README.md");

      const { removed, kept } = yield* yield* afterWaitingItsTurn(
        state,
        createFor("holding"),
        taskFolders.remove({
          root,
          force: true,
          forget: true,
          projectCommands: "permitted",
          deleteBranch: "pending",
          keepLocalWork: true,
        }),
        fileSystem.writeFileString(edited, "work"),
      );

      assert.deepEqual(removed, []);
      assert.match(kept[0]?.reason ?? "", /uncommitted changes/);
      assert.equal(yield* fileSystem.readFileString(edited), "work");
      assert.isFalse(yield* ran("remove"));
    }),
  ),
);

it.live.each([
  { source: "deleted from the project", copy: "left behind" },
  { source: "deleted from the project", copy: "left without its .git file" },
  { source: "deleted from the project", copy: "deleted too" },
  { source: "deleted from the project", copy: "emptied but for node_modules" },
  { source: "deleted from the project", copy: "replaced by a clone" },
  { source: "kept in the project", copy: "replaced by a clone" },
])("resumes once a found repository is $source, its worktree $copy", ({ source, copy }) =>
  withState((state) =>
    Effect.gen(function* () {
      const { fileSystem, path, run, repository } = yield* fixture;
      const taskFolders = yield* TaskFolders.TaskFolders;
      const project = yield* repository("app");
      const dependency = yield* repository("app/vendor/lib");
      state.workspaceRoot = project;
      const { taskFolder } = yield* create("feature");
      assert.lengthOf(taskFolder.repositories, 1);
      const worktree = path.join(taskFolder.projectPath, "vendor", "lib");
      const keepsFiles = copy.startsWith("left");
      if (keepsFiles) yield* fileSystem.writeFileString(path.join(worktree, "edit.txt"), "mine\n");
      else yield* removeOnceReleased(worktree);
      if (copy === "left without its .git file") {
        yield* fileSystem.remove(path.join(worktree, ".git"));
      }
      if (copy === "emptied but for node_modules") {
        yield* fileSystem.makeDirectory(path.join(worktree, "node_modules"), { recursive: true });
      }
      if (copy === "replaced by a clone") {
        yield* run(project, "clone", dependency, worktree);
      }
      if (source === "deleted from the project") {
        yield* removeOnceReleased(dependency);
      }

      // Every turn restores first, so the second pass meets the record the first one left.
      for (let turn = 0; turn < 2; turn++) {
        const recorded = yield* taskFolders.find(taskFolder.root);
        yield* taskFolders.restore({
          taskFolder: recorded!,
          branch: "feature",
          projectCommands: "permitted",
          recreate: ({ repositoryPath }) =>
            Effect.die(`nothing to recreate from ${path.relative(project, repositoryPath)}`),
        });
      }
      assert.deepEqual(
        (yield* taskFolders.find(taskFolder.root))?.repositories,
        keepsFiles ? taskFolder.repositories : [],
      );
      if (keepsFiles) {
        assert.equal(yield* fileSystem.readFileString(path.join(worktree, "edit.txt")), "mine\n");
      }
    }),
  ),
);

/** The service under Windows path rules: `C:\\` is a temporary folder that ignores letter case. */
const withWindowsPaths = <A, E>(
  state: TaskFoldersTestState,
  test: Effect.Effect<A, E, TaskFolders.TaskFolders | TaskFolderStore.TaskFolderStore>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const hostPath = yield* Path.Path;
    const drive = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-task-folders-drive-" });
    const onDrive = (target: string) =>
      /^c:\\/i.test(target)
        ? hostPath.join(drive, ...target.slice(3).toLowerCase().split("\\"))
        : target;
    for (const name of ["shop", "shared"]) {
      const gitDirectory = hostPath.join(drive, "demo", name, ".git");
      yield* fileSystem.makeDirectory(gitDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        hostPath.join(gitDirectory, "head"),
        "ref: refs/heads/main\n",
      );
    }
    const windows = Layer.merge(
      NodePath.layerWin32,
      Layer.succeed(
        FileSystem.FileSystem,
        FileSystem.FileSystem.of({
          ...fileSystem,
          exists: (target) => fileSystem.exists(onDrive(target)),
          stat: (target) => fileSystem.stat(onDrive(target)),
          readDirectory: (target, options) => fileSystem.readDirectory(onDrive(target), options),
          readFileString: (target, encoding) =>
            fileSystem.readFileString(onDrive(target), encoding),
        }),
      ),
    );
    return yield* test.pipe(
      Effect.provide(layerTaskFoldersWithGit(state).pipe(Layer.provide(windows))),
    );
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-folders-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

it.live("plans a worktree for a tracked repository spelled in another case on Windows", () =>
  withWindowsPaths(
    { workspaceRoot: "C:\\demo\\Shop", trackedFolders: tracked("C:\\demo\\Shared"), thread: null },
    Effect.gen(function* () {
      const taskFolders = yield* TaskFolders.TaskFolders;
      const plan = yield* taskFolders.plan({
        projectId,
        repositories: [{ path: "C:\\demo\\shared" }],
      });
      assert.deepEqual(plan?.repositories, [{ name: "Shared", path: "C:\\demo\\Shared" }]);
    }),
  ),
);

it.live("recognises a thread's repository spelled in another case on Windows", () =>
  withWindowsPaths(
    {
      workspaceRoot: "C:\\demo\\Shop",
      trackedFolders: tracked("C:\\demo\\Shared"),
      thread: { worktreePath: "C:\\worktrees\\task\\Shop", branch: "feature" },
    },
    Effect.gen(function* () {
      const taskFolders = yield* TaskFolders.TaskFolders;
      yield* (yield* TaskFolderStore.TaskFolderStore).put({
        root: "C:\\worktrees\\task",
        projectId,
        projectRoot: "C:\\demo\\Shop",
        anchor: "C:\\demo",
        projectPath: "C:\\worktrees\\task\\Shop",
        projectIsWorktree: true,
        repositories: [
          {
            name: "Shared",
            repositoryPath: "C:\\demo\\Shared",
            worktreePath: "C:\\worktrees\\task\\Shared",
          },
        ],
      });
      const add = (repositoryPath: string) =>
        taskFolders.addRepository({ threadId, repositoryPath, startFromOrigin: false }).pipe(
          Effect.flip,
          Effect.map((error) => error.detail),
        );
      const saved = yield* add("C:\\demo\\Shared");
      assert.equal(saved, "Shared already has a worktree in this thread.");
      assert.equal(yield* add("C:\\demo\\shared"), saved);
    }),
  ),
);
