import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeLinkedWorktree } from "./worktreeRemoval.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-removal-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

it.layer(layerTest)("removeLinkedWorktree", (it) => {
  // A crash between replacing the link and restoring it would leave no `.git` at all.
  it.effect.skipIf(!symlinksSupported)(
    "leaves a locked git-annex worktree's .git symlink untouched",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const command = (cwd: string, args: string[]) =>
          git.execute({ operation: "worktree-removal-test", cwd, args });
        const root = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-removal-" }),
        );
        const repo = path.join(root, "repo");
        const worktreePath = path.join(root, "worktree");
        yield* fileSystem.makeDirectory(repo);
        yield* command(repo, ["init", "-b", "main"]);
        yield* command(repo, ["config", "user.email", "removal@example.test"]);
        yield* command(repo, ["config", "user.name", "Removal test"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "initial"]);
        yield* command(repo, ["worktree", "add", "-b", "annexed", worktreePath]);
        const adminDir = (yield* command(worktreePath, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        yield* command(repo, ["worktree", "lock", "--reason", "keep me", worktreePath]);
        const gitEntry = path.join(worktreePath, ".git");
        yield* fileSystem.remove(gitEntry);
        yield* fileSystem.symlink(adminDir, gitEntry);
        const link = yield* fileSystem.readLink(gitEntry);

        const changed: string[] = [];
        const removals: ReadonlyArray<string>[] = [];
        const error = yield* removeLinkedWorktree({
          operation: "worktree-removal-test",
          cwd: repo,
          worktreePath,
          force: true,
          execute: git.execute,
          run: (args) =>
            Effect.suspend(() => {
              removals.push(args);
              return command(repo, [...args]);
            }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            remove: (target, options) =>
              Effect.suspend(() => {
                changed.push(target);
                return fileSystem.remove(target, options);
              }),
          }),
          Effect.flip,
        );

        assert.include(error.message, "cannot remove a locked working tree, lock reason: keep me");
        assert.deepEqual(changed, []);
        assert.deepEqual(removals, []);
        assert.equal(yield* fileSystem.readLink(gitEntry), link);
      }),
  );

  it.effect("explains in one line how to unlock a worktree whose creation was interrupted", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const command = (cwd: string, args: string[]) =>
        git.execute({ operation: "worktree-removal-test", cwd, args });
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-removal-" }),
      );
      const repo = path.join(root, "repo");
      const worktreePath = path.join(root, "worktree");
      yield* fileSystem.makeDirectory(repo);
      yield* command(repo, ["init", "-b", "main"]);
      yield* command(repo, ["config", "user.email", "removal@example.test"]);
      yield* command(repo, ["config", "user.name", "Removal test"]);
      yield* command(repo, ["commit", "--allow-empty", "-m", "initial"]);
      yield* command(repo, ["worktree", "add", "-b", "interrupted", worktreePath]);
      const reason = "t3-create-0b0f1c52-6a0e-4c0b-9d0a-5a1f6f1c2d3e";
      yield* command(repo, ["worktree", "lock", "--reason", reason, worktreePath]);

      const error = yield* removeLinkedWorktree({
        operation: "worktree-removal-test",
        cwd: repo,
        worktreePath,
        force: true,
        execute: git.execute,
        run: (args) => command(repo, [...args]),
      }).pipe(Effect.flip);

      const line = error.message.split("\n").find((text) => text.includes(reason));
      assert.include(line, "cannot remove a locked working tree");
      assert.include(line, "git worktree unlock -- .");
      assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, ".git")));
    }),
  );
});
