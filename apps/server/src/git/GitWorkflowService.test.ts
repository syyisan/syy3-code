import { assert, it } from "@effect/vitest";
import { GitCommandError, type GitManagerServiceError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import { withStartupReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";

const checkoutRoot = "/checkout-lease-test";
// Synchronous, so a fiber either takes a reservation at once or is parked on it.
const checkoutFileSystem = FileSystem.makeNoop({
  realPath: (candidate) => Effect.succeed(candidate),
});

/** The workflow over a repository whose branch switches only report that they ran. */
const layerCheckout = (hooks: {
  readonly onResolve?: Effect.Effect<void>;
  readonly onMove: Effect.Effect<void>;
}) =>
  GitWorkflowService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
          resolve: () =>
            (hooks.onResolve ?? Effect.void).pipe(
              Effect.as({
                kind: "git",
                repository: { rootPath: checkoutRoot },
              } as VcsDriverRegistry.VcsDriverHandle),
            ),
        }),
        Layer.mock(GitManager.GitManager)({
          preparePullRequestThread: () => hooks.onMove.pipe(Effect.as({} as never)),
          runStackedAction: (_input, options) => {
            const checkout = (options?.beforeCheckout ?? Effect.void).pipe(
              Effect.andThen(hooks.onMove),
            );
            return (options?.withCheckout?.(checkout) ?? checkout).pipe(Effect.as({} as never));
          },
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          switchRef: () => hooks.onMove.pipe(Effect.as({} as never)),
          createRef: () => hooks.onMove.pipe(Effect.as({} as never)),
        }),
        Layer.succeed(FileSystem.FileSystem, checkoutFileSystem),
      ),
    ),
  );

/** The workflow over real Git, on the given platform services. */
const layerGitWorkflow = (platformLayer: Layer.Layer<never>) =>
  GitWorkflowService.layer.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        resolve: ({ cwd }) =>
          Effect.succeed({
            kind: "git",
            repository: { rootPath: cwd },
          } as VcsDriverRegistry.VcsDriverHandle),
      }),
    ),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-workflow-" }).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Layer.provideMerge(platformLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** A clone of `main` one commit behind its remote, which rewrote `tracked.txt`. */
const makeBehindMain = Effect.fnUntraced(function* (cwd: string, remote: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const file = path.join(cwd, "tracked.txt");
  const git = (...args: ReadonlyArray<string>) =>
    driver
      .execute({ operation: "test.git", cwd, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  yield* git("init", "-b", "main");
  yield* git("config", "user.email", "t@t");
  yield* git("config", "user.name", "t");
  yield* git("config", "core.autocrlf", "false");
  yield* git("init", "--bare", "-b", "main", remote);
  yield* fileSystem.writeFileString(file, "one\n");
  yield* fileSystem.writeFileString(path.join(cwd, "other.txt"), "other\n");
  yield* git("add", ".");
  yield* git("commit", "-m", "one");
  const oldHead = yield* git("rev-parse", "HEAD");
  yield* fileSystem.writeFileString(file, "two\n");
  yield* git("commit", "-am", "two");
  const remoteHead = yield* git("rev-parse", "HEAD");
  yield* git("remote", "add", "origin", remote);
  yield* git("push", "-u", "origin", "main");
  yield* git("reset", "--hard", oldHead);
  return { oldHead, remoteHead };
});

const layerSilentPull = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        const handle = yield* delegate.spawn(command);
        if (!ChildProcess.isStandardCommand(command) || !command.args.includes("pull")) {
          return handle;
        }
        return ChildProcessSpawner.makeHandle({
          ...handle,
          stderr: Stream.filter(handle.stderr, () => false),
        });
      }),
    ),
  ),
).pipe(Layer.provide(NodeServices.layer));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("names core.worktree when a redirected work tree blocks a command", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-git-redirect-" });
      const path = yield* Path.Path;
      const cwd = path.join(root, "project");
      const other = path.join(root, "other");
      yield* fs.makeDirectory(cwd);
      yield* fs.makeDirectory(other);
      const git = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [["init"], ["config", "--local", "core.worktree", other]]) {
        yield* git.execute({ operation: "test.setupRepo", cwd, args });
      }
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.isFalse((yield* workflow.listRefs({ cwd })).isRepo);
      const commitError = yield* workflow.hasCommit({ cwd, refName: "HEAD" }).pipe(Effect.flip);
      assert.include(commitError.message, "core.worktree");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.effect(VcsDriverRegistry.VcsDriverRegistry, VcsDriverRegistry.make).pipe(
              Layer.provide(
                Layer.mock(VcsProjectConfig.VcsProjectConfig)({
                  resolveKind: (input) => Effect.succeed(input.requestedKind ?? "auto"),
                }),
              ),
            ),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-redirect-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads the branch of a repository the caller names, which detection cannot find", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const repository = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-named-repo-" });
      const workTree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-named-tree-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({
        operation: "test.setupRepo",
        cwd: repository,
        args: ["init", "-b", "named"],
      });
      const branch = yield* workflow.currentBranch(workTree).pipe(
        Effect.provideService(GitVcsDriver.NamedRepository, {
          workTree,
          gitDir: `${repository}/.git`,
        }),
      );
      assert.strictEqual(branch, "named");
      assert.strictEqual(yield* workflow.currentBranch(workTree), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              detect: () => Effect.succeed(null),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect.each(["switchRef", "createRef", "preparePullRequestThread"] as const)(
    "%s looks for running threads only once the checkout is its own",
    (operation) =>
      Effect.gen(function* () {
        const order: string[] = [];
        const held = yield* Deferred.make<void>();
        const queued = yield* Deferred.make<void>();
        let threadRunning = false;
        const layerWorkflow = layerCheckout({
          onResolve: Deferred.succeed(queued, undefined).pipe(Effect.asVoid),
          onMove: Effect.sync(() => order.push("moved")).pipe(Effect.asVoid),
        });
        // Another Git action holds the checkout, and a thread starts working before it is done.
        const holder = yield* withWorkspaceLease(
          checkoutRoot,
          Effect.gen(function* () {
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(queued);
            threadRunning = true;
          }),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(held);
        const beforeCheckout = Effect.suspend(() =>
          threadRunning
            ? Effect.fail(
                new GitCommandError({
                  operation,
                  command: "git checkout",
                  cwd: checkoutRoot,
                  detail: "still working",
                }),
              )
            : Effect.void,
        );
        const error = yield* Effect.flatMap(
          GitWorkflowService.GitWorkflowService,
          (workflow): Effect.Effect<unknown, GitManagerServiceError> => {
            switch (operation) {
              case "switchRef":
                return workflow.switchRef(
                  { cwd: checkoutRoot, refName: "topic" },
                  { beforeCheckout },
                );
              case "createRef":
                return workflow.createRef(
                  { cwd: checkoutRoot, refName: "topic", switchRef: true },
                  { beforeCheckout },
                );
              case "preparePullRequestThread":
                return workflow.preparePullRequestThread(
                  { cwd: checkoutRoot, reference: "1", mode: "local" },
                  { beforeCheckout },
                );
            }
          },
        ).pipe(Effect.asVoid, Effect.provide(layerWorkflow), Effect.flip);
        yield* Fiber.join(holder);
        assert.include(error.message, "still working");
        assert.deepEqual(order, []);
      }),
  );

  it.effect.each(["switchRef", "runStackedAction"] as const)(
    "%s lets no turn start between that look and the branch switch",
    (operation) =>
      Effect.gen(function* () {
        const order: string[] = [];
        const path = yield* Path.Path;
        const beforeCheckout = Effect.gen(function* () {
          order.push("checked");
          yield* withStartupReservation(
            checkoutFileSystem,
            path,
            [path.join(checkoutRoot, "packages")],
            Effect.sync(() => order.push("turn started")),
          ).pipe(Effect.forkDetach({ startImmediately: true }));
        });
        const layerWorkflow = layerCheckout({
          onMove: Effect.sync(() => order.push("moved")).pipe(Effect.asVoid),
        });
        yield* Effect.flatMap(
          GitWorkflowService.GitWorkflowService,
          (workflow): Effect.Effect<unknown, GitManagerServiceError> =>
            operation === "switchRef"
              ? workflow.switchRef({ cwd: checkoutRoot, refName: "topic" }, { beforeCheckout })
              : workflow.runStackedAction(
                  { cwd: checkoutRoot, actionId: "action", action: "commit", featureBranch: true },
                  { beforeCheckout },
                ),
        ).pipe(Effect.provide(layerWorkflow));
        yield* Effect.yieldNow;
        assert.deepEqual(order, ["checked", "moved", "turn started"]);
      }),
  );

  it.effect("removes a worktree of a project the registry cannot resolve, such as a bare one", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      yield* workflow.removeWorktree({ cwd: "/repo.git", path: "/wt/feature", force: true });
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.die("a bare repository has no work tree to resolve"),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              removeWorktree: () => Effect.void,
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect.each([
    { local: "an edited tracked file", auto: "working-tree-changes", manual: "refused" },
    {
      local: "an untracked file the pull would add",
      auto: "working-tree-changes",
      manual: "refused",
    },
    { local: "an unrelated untracked file", auto: "working-tree-changes", manual: "pulled" },
    { local: "a staged file", auto: "working-tree-changes", manual: "pulled" },
    { local: "a local-only commit", auto: "checkout-changed", manual: "refused" },
    { local: "another branch", auto: "checkout-changed", manual: "refused" },
  ] as const)("a pull never discards $local", ({ local, auto, manual }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pull-keeps-" });
      const cwd = path.join(parent, "repo");
      const git = (...args: ReadonlyArray<string>) =>
        driver
          .execute({
            operation: "test.git",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
          })
          .pipe(Effect.map((result) => result.stdout.trim()));
      const write = (name: string, contents: string) =>
        fileSystem.writeFileString(path.join(cwd, name), contents);
      yield* fileSystem.makeDirectory(cwd);
      yield* git("init", "-b", "main");
      yield* git("init", "--bare", "-b", "main", path.join(parent, "remote.git"));
      yield* write("tracked.txt", "one\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "one");
      const oldHead = yield* git("rev-parse", "HEAD");
      yield* write("tracked.txt", "two\n");
      yield* write("added.txt", "from the remote\n");
      yield* git("add", ".");
      yield* git("commit", "-m", "two");
      const remoteHead = yield* git("rev-parse", "HEAD");
      yield* git("remote", "add", "origin", path.join(parent, "remote.git"));
      yield* git("push", "-u", "origin", "main");
      yield* git("reset", "--hard", oldHead);

      const file =
        local === "an edited tracked file"
          ? "tracked.txt"
          : local === "an untracked file the pull would add"
            ? "added.txt"
            : "mine.txt";
      if (local === "another branch") yield* git("checkout", "-b", "topic");
      yield* write(file, "local work\n");
      if (local === "a staged file") yield* git("add", file);
      if (local === "a local-only commit" || local === "another branch") {
        yield* git("add", file);
        yield* git("commit", "-m", "local work");
      }
      const observe = Effect.all({
        head: git("rev-parse", "HEAD"),
        main: git("rev-parse", "main"),
        status: git("status", "--porcelain", "--untracked-files=all"),
        contents: fileSystem.readFileString(path.join(cwd, file)),
      });
      const before = yield* observe;

      assert.equal(yield* workflow.autoPullDefaultBranch(cwd, "main"), auto);
      assert.deepEqual(yield* observe, before);

      const pull = yield* Effect.exit(workflow.pullCurrentBranch(cwd));
      const after = yield* observe;
      assert.equal(pull._tag, manual === "pulled" ? "Success" : "Failure");
      assert.deepEqual(after, {
        ...before,
        ...(manual === "pulled" ? { head: remoteHead, main: remoteHead } : {}),
      });
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow(Layer.empty))),
  );

  it.effect.each([
    { settings: { "merge.autoStash": "true" }, version: "the installed Git" },
    {
      settings: { "pull.rebase": "true", "rebase.autoStash": "true" },
      version: "the installed Git",
    },
    { settings: { "branch.main.mergeOptions": "--autostash" }, version: "the installed Git" },
    { settings: { "merge.autoStash": "true" }, version: "git version 2.26.0" },
    {
      settings: { "pull.rebase": "true", "rebase.autoStash": "true" },
      version: "git version 2.26.0",
    },
  ])("autostash stays out of automatic pulls: $settings, $version", ({ settings, version }) => {
    // Makes the edit just before Git starts the pull, after every check has passed.
    let beforePull = Effect.void as Effect.Effect<void>;
    const pulls: Array<ReadonlyArray<string>> = [];
    const layerSpawner = Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
          if (command.args.includes("pull")) {
            pulls.push(command.args.map(String));
            return beforePull.pipe(Effect.andThen(delegate.spawn(command)));
          }
          return command.args.includes("version") && version !== "the installed Git"
            ? Effect.map(delegate.spawn(command), (handle) =>
                ChildProcessSpawner.makeHandle({
                  ...handle,
                  stdout: Stream.encodeText(Stream.make(`${version}\n`)),
                }),
              )
            : delegate.spawn(command);
        }),
      ),
    ).pipe(Layer.provide(NodeServices.layer));
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pull-stash-" });
      const cwd = path.join(parent, "repo");
      const file = path.join(cwd, "tracked.txt");
      const git = (...args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.git", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      yield* fileSystem.makeDirectory(cwd);
      const { oldHead, remoteHead } = yield* makeBehindMain(cwd, path.join(parent, "remote.git"));
      for (const [key, value] of Object.entries(settings)) yield* git("config", key, value);

      const edit = fileSystem.writeFileString(file, "local work\n").pipe(Effect.orDie);
      beforePull = edit;
      const refused = yield* Effect.exit(workflow.autoPullDefaultBranch(cwd, "main"));
      assert.equal(refused._tag, "Failure");
      assert.equal(yield* git("rev-parse", "HEAD"), oldHead);
      assert.equal(yield* fileSystem.readFileString(file), "local work\n");
      assert.equal(yield* git("stash", "list"), "");
      assert.equal(
        pulls.some((args) => args.includes("--no-autostash")),
        version === "the installed Git",
      );

      beforePull = Effect.void;
      yield* git("checkout", "--", "tracked.txt");
      const pulled = yield* workflow.autoPullDefaultBranch(cwd, "main");
      assert.equal(typeof pulled === "string" ? pulled : pulled.status, "pulled");
      assert.equal(yield* git("rev-parse", "HEAD"), remoteHead);
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow(layerSpawner)));
  });

  // Git words the conflict differently by version, so the result must not depend on its message.
  it.effect("a manual pull that conflicts with the changes Git stashed is not a success", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pull-stash-" });
      const cwd = path.join(parent, "repo");
      const git = (...args: ReadonlyArray<string>) =>
        driver
          .execute({ operation: "test.git", cwd, args })
          .pipe(Effect.map((result) => result.stdout.trim()));
      yield* fileSystem.makeDirectory(cwd);
      yield* makeBehindMain(cwd, path.join(parent, "remote.git"));
      yield* git("config", "merge.autoStash", "true");
      const file = path.join(cwd, "tracked.txt");

      yield* fileSystem.writeFileString(file, "local work\n");
      // The conflict is outside the project folder, as in a monorepo.
      const project = path.join(cwd, "packages");
      yield* fileSystem.makeDirectory(project);
      const error = yield* Effect.flip(workflow.pullCurrentBranch(project));
      assert.include(error.message, "conflict");
      assert.notEqual(yield* git("stash", "list"), "");

      // Without a conflict the user's setting still applies, and the stash above is not mistaken
      // for a new one.
      yield* git("reset", "--hard", "HEAD~1");
      yield* fileSystem.writeFileString(path.join(cwd, "other.txt"), "local work\n");
      assert.equal((yield* workflow.pullCurrentBranch(cwd)).status, "pulled");
      assert.equal(yield* fileSystem.readFileString(path.join(cwd, "other.txt")), "local work\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow(layerSilentPull))),
  );

  // Status polls on a WSL drive mount relax the stat check while the index refresh runs.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "shows a WSL drive checkout's hidden edit once a slow refresh finishes, and never pulls over it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-remote-" });
        const mountPoint = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wsl-drive-" }),
        );
        // The first refresh is held until released; any later one counts as slow and never ends.
        const refreshHeld = yield* Deferred.make<void>();
        const releaseRefresh = yield* Deferred.make<void>();
        const laterRefreshStarted = yield* Deferred.make<void>();
        const testDone = yield* Deferred.make<void>();
        let refreshes = 0;
        let released = false;
        const holdRefreshes = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (delegate) =>
            ChildProcessSpawner.make((command) =>
              Effect.map(delegate.spawn(command), (handle) => {
                if (!ChildProcess.isStandardCommand(command) || !command.args.includes("--refresh"))
                  return handle;
                const hold =
                  ++refreshes === 1
                    ? Deferred.succeed(refreshHeld, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseRefresh)),
                      )
                    : released
                      ? Deferred.succeed(laterRefreshStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(testDone)),
                        )
                      : Effect.void;
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: hold.pipe(Effect.andThen(handle.exitCode)),
                });
              }),
            ),
          ),
        );
        const onWslDrive = Layer.mergeAll(
          holdRefreshes,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (delegate) => ({
              ...delegate,
              readFileString: (path: string, encoding?: string) =>
                path === "/proc/self/mountinfo"
                  ? Effect.succeed(
                      [
                        "1 0 8:32 / / rw,relatime - ext4 /dev/sdc rw",
                        `2 1 0:52 / ${mountPoint} rw - 9p C:\\134 rw,aname=drvfs;path=C:\\`,
                      ].join("\n"),
                    )
                  : delegate.readFileString(path, encoding),
            })),
          ),
        ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

        yield* Effect.gen(function* () {
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const workflow = yield* GitWorkflowService.GitWorkflowService;
          const path = yield* Path.Path;
          const git = (cwd: string, args: ReadonlyArray<string>) =>
            driver
              .execute({
                operation: "test.setupRepo",
                cwd,
                args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
              })
              .pipe(Effect.map((result) => result.stdout.trim()));
          const cwd = path.join(mountPoint, "repo");
          const assetPath = path.join(cwd, "asset.txt");
          yield* git(remote, ["init", "--bare", "-b", "main"]);
          yield* git(mountPoint, ["init", "-b", "main", "repo"]);
          // The host's own Git config may already relax the stat check; pin Git's default.
          yield* git(cwd, ["config", "core.checkStat", "default"]);
          yield* git(cwd, ["config", "core.trustctime", "true"]);
          yield* fileSystem.writeFileString(assetPath, "original\n");
          // An mtime older than the index keeps Git's racy-entry check from reading the file anyway.
          yield* fileSystem.utimes(assetPath, 1, 1);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "asset"]);
          yield* git(cwd, ["remote", "add", "origin", remote]);
          yield* git(cwd, ["commit", "--allow-empty", "-m", "upstream"]);
          yield* git(cwd, ["push", "-u", "origin", "main"]);
          yield* git(cwd, ["reset", "--keep", "HEAD~1"]);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          // Same size and mtime, new inode and contents.
          yield* fileSystem.writeFileString(`${assetPath}.copy`, "modified\n");
          yield* fileSystem.utimes(`${assetPath}.copy`, 1, 1);
          yield* fileSystem.rename(`${assetPath}.copy`, assetPath);

          const poll = yield* driver.statusDetailsLocal(cwd).pipe(Effect.forkChild);
          yield* Deferred.await(refreshHeld);
          yield* TestClock.adjust("3 seconds");
          assert.isFalse((yield* Fiber.join(poll)).hasWorkingTreeChanges);

          assert.equal(yield* workflow.autoPullDefaultBranch(cwd, "main"), "working-tree-changes");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);

          // The refresh leaves the dirty entry stale, so the index stays byte for byte the same.
          released = true;
          yield* Deferred.succeed(releaseRefresh, undefined);
          for (const _ of [1, 2]) {
            const status = yield* Effect.raceFirst(
              driver.statusDetailsLocal(cwd),
              Deferred.await(laterRefreshStarted).pipe(
                Effect.andThen(Effect.die("a poll waited on another timed index refresh")),
              ),
            );
            assert.deepStrictEqual(status.workingTree.files, [
              { path: "asset.txt", insertions: 1, deletions: 1 },
            ]);
          }
        }).pipe(
          Effect.ensuring(
            Deferred.succeed(releaseRefresh, undefined).pipe(
              Effect.andThen(Deferred.succeed(testDone, undefined)),
            ),
          ),
          Effect.provide(layerGitWorkflow(onWslDrive)),
        );
      }).pipe(Effect.scoped),
  );
});

it.effect("reads a commit a partial clone lacks as missing only when asked not to fetch it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const workflow = yield* GitWorkflowService.GitWorkflowService;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-partial-clone-" });
    const [source, remote, cwd] = ["source", "remote", "clone"].map((name) =>
      path.join(root, name),
    ) as [string, string, string];
    const git = (at: string, ...args: ReadonlyArray<string>) =>
      driver
        .execute({ operation: "test.git", cwd: at, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const commit = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m"];
    yield* git(root, "init", "-b", "main", source);
    yield* git(root, "init", "--bare", "-b", "main", remote);
    yield* git(
      root,
      "config",
      "--file",
      path.join(remote, "config"),
      "uploadpack.allowFilter",
      "true",
    );
    yield* git(
      root,
      "config",
      "--file",
      path.join(remote, "config"),
      "uploadpack.allowAnySHA1InWant",
      "true",
    );
    yield* git(source, ...commit, "one");
    yield* git(source, "push", remote, "main");
    yield* git(root, "clone", "--filter=blob:none", (yield* path.toFileUrl(remote)).href, cwd);
    yield* git(source, ...commit, "from a fork");
    yield* git(source, "push", remote, "HEAD:refs/pull/1/head");
    const refName = yield* git(source, "rev-parse", "HEAD");

    assert.isFalse(yield* workflow.hasCommit({ cwd, refName, localOnly: true }));
    assert.isTrue(yield* workflow.hasCommit({ cwd, refName }));
  }).pipe(Effect.scoped, Effect.provide(layerGitWorkflow(Layer.empty))),
);
