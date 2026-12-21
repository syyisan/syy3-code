import { assert, it } from "@effect/vitest";
import { GitCommandError, type GitManagerServiceError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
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

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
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
});
