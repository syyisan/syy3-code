// @effect-diagnostics nodeBuiltinImport:off - Windows junctions need Node's symlink type argument.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import { withWorkspaceLease } from "./workspaceLease.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

/** A second caller of `other` must wait while the lease on `held` is taken. */
const assertSameLease = (held: string, other: string) =>
  Effect.gen(function* () {
    let entered = false;
    const contender = yield* withWorkspaceLease(
      held,
      Effect.gen(function* () {
        const fiber = yield* withWorkspaceLease(
          other,
          Effect.sync(() => {
            entered = true;
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        assert.isFalse(entered, `${other} took a second lease beside ${held}`);
        return fiber;
      }),
    );
    yield* Fiber.join(contender);
    assert.isTrue(entered);
  });

const makeWorktree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "workspace-lease-" });
  const parent = path.join(root, "parent");
  const worktree = path.join(parent, "worktree");
  yield* fileSystem.makeDirectory(worktree, { recursive: true });
  return { root, parent, worktree };
});

it.layer(NodeServices.layer)("withWorkspaceLease", (it) => {
  // A junction needs no privilege on Windows; POSIX ignores the type and makes a symlink.
  it.effect.skipIf(!windowsHost && !symlinksSupported)(
    "shares one lease between a directory and its path through a linked parent",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, parent, worktree } = yield* makeWorktree;
        const alias = path.join(root, "alias");
        NodeFS.symlinkSync(parent, alias, "junction");
        yield* assertSameLease(worktree, path.join(alias, "worktree"));
        yield* assertSameLease(path.join(alias, "worktree"), worktree);
        // Storage cleanup removes worktrees, and a restore leases the path before it is back.
        yield* assertSameLease(
          path.join(parent, "removed", "worktree"),
          path.join(alias, "removed", "worktree"),
        );
      }),
  );

  it.effect.skipIf(!windowsHost && !symlinksSupported)(
    "shares one lease between a removed directory and a link that still points at it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, worktree } = yield* makeWorktree;
        const alias = path.join(root, "alias");
        const aliasOfAlias = path.join(root, "alias-of-alias");
        NodeFS.symlinkSync(worktree, alias, "junction");
        NodeFS.symlinkSync(alias, aliasOfAlias, "junction");
        yield* fileSystem.remove(worktree, { recursive: true });
        yield* assertSameLease(worktree, alias);
        yield* assertSameLease(aliasOfAlias, worktree);
        yield* assertSameLease(path.join(worktree, "nested"), path.join(alias, "nested"));
        // A link to itself names no folder; taking its lease must still finish.
        const loop = path.join(root, "loop");
        NodeFS.symlinkSync(loop, loop, "junction");
        yield* withWorkspaceLease(loop, Effect.void);
      }),
  );

  it.effect.skipIf(!windowsHost)("shares one lease between spellings that differ in case", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { parent, worktree } = yield* makeWorktree;
      const driveCase = (target: string) =>
        target.charAt(0) === target.charAt(0).toUpperCase()
          ? target.charAt(0).toLowerCase() + target.slice(1)
          : target.charAt(0).toUpperCase() + target.slice(1);
      yield* assertSameLease(worktree, driveCase(worktree));
      yield* assertSameLease(worktree, worktree.toUpperCase());
      const missing = path.join(parent, "Removed");
      yield* assertSameLease(missing, driveCase(missing.toLowerCase()));
    }),
  );

  it.effect("shares one lease with a folder that is deleted while its path is read", () =>
    Effect.gen(function* () {
      const { worktree } = yield* makeWorktree;
      const deletedDuringRead = Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeFS.realpathSync, "native").mockImplementationOnce(() => {
            NodeFS.rmSync(worktree, { recursive: true });
            // What Windows answers for a folder that went after the call opened it.
            return "C:\\$Extend\\$Deleted\\01D20000000D03DA4531C802";
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      let entered = false;
      const contender = yield* withWorkspaceLease(
        worktree,
        Effect.gen(function* () {
          yield* deletedDuringRead;
          const fiber = yield* withWorkspaceLease(
            worktree,
            Effect.sync(() => {
              entered = true;
            }),
          ).pipe(Effect.forkChild({ startImmediately: true }));
          assert.isFalse(NodeFS.existsSync(worktree));
          assert.isFalse(entered, "took a second lease on the folder being deleted");
          return fiber;
        }),
      );
      yield* Fiber.join(contender);
      assert.isTrue(entered);
    }),
  );

  it.effect("keeps separate leases for separate directories that do not exist", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { parent } = yield* makeWorktree;
      // Nesting would never finish if both resolved to the parent they share.
      yield* withWorkspaceLease(
        path.join(parent, "first"),
        withWorkspaceLease(path.join(parent, "second"), Effect.void),
      );
    }),
  );
});
