// @effect-diagnostics nodeBuiltinImport:off -- a folder is held open the way another program does it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { removeRebuildableFolders, removeWorktreeContents } from "./worktreeContentsWorker.ts";
import { removeLinkedWorktree, worktreeIdentity } from "./worktreeRemoval.ts";

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-worktree-removal-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

// On Windows a running process holds its working directory. A read-only folder is the closest
// thing elsewhere, except for root.
const holdsFolders = HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() !== 0;
const holdFolder = async (folder: string) => {
  if (HostProcess.Platform.defaultValue() !== "win32") {
    await NodeFSP.chmod(folder, 0o555);
    return () => NodeFSP.chmod(folder, 0o755);
  }
  const holder = NodeChildProcess.spawn(
    process.execPath,
    ["-e", "console.log('held'); setInterval(() => {}, 1000)"],
    { cwd: folder, stdio: ["ignore", "pipe", "ignore"] },
  );
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  return async () => {
    if (holder.exitCode !== null || holder.signalCode !== null) return;
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    holder.kill();
    await exited;
  };
};

/** Removes a worktree whose `build` folder is held until the first attempt has failed. */
const removeHeldWorktree = Effect.fn("removeHeldWorktree")(function* (input: {
  readonly force: boolean;
  readonly changedBefore?: boolean;
  readonly retryChanged?: boolean;
  readonly afterFirstAttempt?: (worktreePath: string) => Promise<unknown>;
}) {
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
  yield* fileSystem.makeDirectory(path.join(repo, "build"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(repo, "build", "out.txt"), "output");
  yield* fileSystem.writeFileString(path.join(repo, ".gitignore"), ".env\n");
  yield* command(repo, ["init", "-b", "main"]);
  yield* command(repo, ["config", "user.email", "removal@example.test"]);
  yield* command(repo, ["config", "user.name", "Removal test"]);
  yield* command(repo, ["add", "."]);
  yield* command(repo, ["commit", "-m", "initial"]);
  yield* command(repo, ["worktree", "add", "-b", "held", worktreePath]);
  if (input.changedBefore) {
    yield* fileSystem.makeDirectory(path.join(worktreePath, "drafts"));
    yield* fileSystem.writeFileString(path.join(worktreePath, "drafts", "one.txt"), "draft");
  }
  const identity = yield* worktreeIdentity(worktreePath);

  const release = yield* Effect.acquireRelease(
    Effect.promise(() => holdFolder(path.join(worktreePath, "build"))),
    (letGo) => Effect.promise(() => letGo().catch(() => {})),
  );
  let attempts = 0;
  const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawner = ChildProcessSpawner.make((child) =>
    Effect.gen(function* () {
      const handle = yield* delegate.spawn(child);
      if (
        !ChildProcess.isStandardCommand(child) ||
        !child.args.includes("__remove-worktree-contents")
      )
        return handle;
      attempts += 1;
      if (attempts > 1) return handle;
      return ChildProcessSpawner.makeHandle({
        ...handle,
        exitCode: handle.exitCode.pipe(
          Effect.tap(() =>
            Effect.promise(async () => {
              await release();
              await input.afterFirstAttempt?.(worktreePath);
            }),
          ),
        ),
      });
    }),
  );
  const result = yield* removeLinkedWorktree({
    operation: "worktree-removal-test",
    cwd: repo,
    worktreePath,
    force: input.force,
    retryChanged: input.retryChanged ?? false,
    identity,
    execute: git.execute,
    run: (args) => command(repo, [...args]),
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.result,
  );
  return {
    removed: Result.isSuccess(result),
    cause: Result.isFailure(result) ? String(result.failure.cause) : "",
    attempts,
    worktreePath,
    beside: (yield* fileSystem.readDirectory(root)).toSorted(),
    registered: yield* fileSystem.exists(path.join(repo, ".git", "worktrees", "worktree")),
  };
});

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

  it.effect.skipIf(!symlinksSupported)(
    "removes the worktree it was told to after git-annex linked its .git",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const command = (cwd: string, args: string[]) =>
          git.execute({ operation: "worktree-removal-test", cwd, args });
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-removal-" });
        const repo = path.join(root, "repo");
        const worktreePath = path.join(root, "worktree");
        yield* fileSystem.makeDirectory(repo);
        yield* command(repo, ["init", "-b", "main"]);
        yield* command(repo, ["config", "user.email", "removal@example.test"]);
        yield* command(repo, ["config", "user.name", "Removal test"]);
        yield* command(repo, ["commit", "--allow-empty", "-m", "initial"]);
        yield* command(repo, ["worktree", "add", "-b", "annexed", worktreePath]);
        const identity = yield* worktreeIdentity(worktreePath);
        assert.isNotNull(identity);

        const gitEntry = path.join(worktreePath, ".git");
        yield* fileSystem.remove(gitEntry);
        yield* fileSystem.symlink(
          path.join("..", "repo", ".git", "worktrees", "worktree"),
          gitEntry,
        );
        assert.equal(yield* worktreeIdentity(worktreePath), identity);
        yield* removeLinkedWorktree({
          operation: "worktree-removal-test",
          cwd: repo,
          worktreePath,
          force: true,
          identity,
          execute: git.execute,
          run: (args) => command(repo, [...args]),
        });
        assert.isFalse(yield* fileSystem.exists(worktreePath));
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

for (const force of [false, true])
  it.live.skipIf(!holdsFolders)(
    `removes a worktree another program had open for a moment, forced: ${force}`,
    () =>
      Effect.gen(function* () {
        const result = yield* removeHeldWorktree({ force });

        assert.isTrue(result.removed);
        assert.isAtLeast(result.attempts, 2);
        assert.deepEqual(result.beside, ["repo"]);
        assert.isFalse(result.registered);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

for (const [name, file] of [
  ["a new file", "notes.txt"],
  ["a file Git ignores", ".env"],
  ["an edit", "build/out.txt"],
] as const)
  it.live.skipIf(!holdsFolders)(`keeps ${name} written before a removal is tried again`, () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const result = yield* removeHeldWorktree({
        force: true,
        afterFirstAttempt: (worktreePath) =>
          NodeFSP.writeFile(path.join(worktreePath, file), "new work"),
      });

      assert.isFalse(result.removed);
      assert.equal(result.attempts, 1);
      assert.deepEqual(result.beside, ["repo", "worktree"]);
      assert.isTrue(result.registered);
      assert.equal(
        yield* fileSystem.readFileString(path.join(result.worktreePath, file)),
        "new work",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

it.live.skipIf(!holdsFolders)("keeps a commit made before a removal is tried again", () =>
  Effect.gen(function* () {
    const result = yield* removeHeldWorktree({
      force: true,
      afterFirstAttempt: async (worktreePath) =>
        NodeChildProcess.execFileSync("git", ["commit", "--allow-empty", "-m", "new work"], {
          cwd: worktreePath,
          stdio: "ignore",
        }),
    });

    assert.isFalse(result.removed);
    assert.equal(result.attempts, 1);
    assert.isTrue(result.registered);
    assert.match(result.cause, /E(?:BUSY|ACCES)[^]*Not tried again: the worktree changed/);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!holdsFolders)("keeps a worktree locked before a removal is tried again", () =>
  Effect.gen(function* () {
    const result = yield* removeHeldWorktree({
      force: true,
      afterFirstAttempt: async (worktreePath) =>
        NodeChildProcess.execFileSync("git", ["worktree", "lock", "--reason", "mine", "."], {
          cwd: worktreePath,
        }),
    });

    assert.isFalse(result.removed);
    assert.equal(result.attempts, 1);
    assert.isTrue(result.registered);
    assert.match(result.cause, /Not tried again: [^]*lock reason: mine/);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!holdsFolders)("keeps another worktree made in its place between two tries", () =>
  Effect.gen(function* () {
    const result = yield* removeHeldWorktree({
      force: true,
      afterFirstAttempt: async (worktreePath) => {
        const repo = NodePath.join(NodePath.dirname(worktreePath), "repo");
        const git = (...args: string[]) =>
          NodeChildProcess.execFileSync("git", args, { cwd: repo, stdio: "ignore" });
        git("worktree", "remove", "--force", worktreePath);
        git("worktree", "add", worktreePath, "held");
      },
    });

    assert.isFalse(result.removed);
    assert.equal(result.attempts, 1);
    assert.deepEqual(result.beside, ["repo", "worktree"]);
    assert.isTrue(result.registered);
    assert.match(result.cause, /is not the working tree to remove/);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!holdsFolders)("keeps a file added to an untracked folder between two tries", () =>
  Effect.gen(function* () {
    const result = yield* removeHeldWorktree({
      force: true,
      changedBefore: true,
      retryChanged: true,
      afterFirstAttempt: async (worktreePath) =>
        NodeFS.writeFileSync(NodePath.join(worktreePath, "drafts", "two.txt"), "new work"),
    });

    assert.isFalse(result.removed);
    assert.equal(result.attempts, 1);
    assert.match(result.cause, /Not tried again: the worktree changed/);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

// Another edit to a file that already differs could not be told apart.
it.live.skipIf(!holdsFolders)("does not try again when the worktree already held changes", () =>
  Effect.gen(function* () {
    const result = yield* removeHeldWorktree({ force: true, changedBefore: true });

    assert.isFalse(result.removed);
    assert.equal(result.attempts, 1);
    assert.deepEqual(result.beside, ["repo", "worktree"]);
    assert.isTrue(result.registered);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

// The other program is stood in for at the moment the folder it writes into is removed.
it.effect.each([
  ["file", (target: string) => NodeFS.writeFileSync(target, "new work")],
  ["folder", (target: string) => NodeFS.mkdirSync(target)],
] as const)("puts a worktree back without replacing a %s written meanwhile", ([name, occupy]) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-contents-" });
    const worktreePath = path.join(root, "worktree");
    const build = path.join(worktreePath, "build");
    const output = path.join(build, "out.txt");
    yield* fileSystem.makeDirectory(build, { recursive: true });
    yield* fileSystem.writeFileString(output, "output");
    yield* fileSystem.writeFileString(path.join(build, "other.txt"), "other");
    yield* fileSystem.writeFileString(path.join(worktreePath, ".git"), "gitdir: elsewhere");
    const exitCode = process.exitCode;
    const rmdirSync = NodeFS.rmdirSync;
    const spy = vi
      .spyOn(process.getBuiltinModule("node:fs"), "rmdirSync")
      .mockImplementation((target, options) => {
        if (target !== build) return rmdirSync(target, options);
        occupy(output);
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        spy.mockRestore();
        process.exitCode = exitCode;
      }),
    );

    const failure = yield* Effect.try({
      try: () => removeWorktreeContents(worktreePath),
      catch: (cause) => String(cause),
    }).pipe(Effect.flip);

    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"));
    assert.isDefined(aside);
    assert.include(failure, aside);
    if (name === "file") assert.equal(NodeFS.readFileSync(output, "utf8"), "new work");
    else assert.isTrue(NodeFS.statSync(output).isDirectory());
    assert.equal(
      NodeFS.readFileSync(path.join(root, aside!, "build", "out.txt"), "utf8"),
      "output",
    );
    // Everything else is back, so the folder is still a worktree.
    assert.deepEqual(NodeFS.readdirSync(worktreePath).toSorted(), [".git", "build"]);
    assert.equal(NodeFS.readFileSync(path.join(build, "other.txt"), "utf8"), "other");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("puts a worktree back without following a link that took a folder's place", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-contents-" });
    const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-outside-" });
    const worktreePath = path.join(root, "worktree");
    const build = path.join(worktreePath, "build");
    const cache = path.join(build, "cache");
    yield* fileSystem.makeDirectory(cache, { recursive: true });
    yield* fileSystem.writeFileString(path.join(cache, "built"), "older");
    yield* fileSystem.writeFileString(path.join(outside, "entry"), "outside");
    const rmdirSync = NodeFS.rmdirSync;
    const spy = vi
      .spyOn(process.getBuiltinModule("node:fs"), "rmdirSync")
      .mockImplementation((target, options) => {
        if (target === build && !NodeFS.existsSync(cache))
          NodeFS.symlinkSync(outside, cache, "junction");
        return rmdirSync(target, options);
      });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

    assert.throws(() => removeWorktreeContents(worktreePath), /could not put back/);

    assert.deepEqual(NodeFS.readdirSync(outside), ["entry"]);
    assert.equal(NodeFS.readFileSync(path.join(outside, "entry"), "utf8"), "outside");
    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.equal(NodeFS.readFileSync(path.join(root, aside, "build/cache/built"), "utf8"), "older");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("deletes installed packages without touching what their links lead to", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "rebuildable-" }),
    );
    const outside = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "rebuildable-outside-" }),
    );
    yield* fileSystem.writeFileString(path.join(outside, "entry"), "outside");
    const install = (folder: string) =>
      Effect.gen(function* () {
        const packages = path.join(root, folder);
        yield* fileSystem.makeDirectory(path.join(packages, "dep"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(packages, "dep", "index.js"), "dep");
        yield* Effect.sync(() => {
          NodeFS.symlinkSync(outside, path.join(packages, "linked"), "junction");
          NodeFS.symlinkSync(outside, path.join(packages, "dep", "linked"), "junction");
        });
        return packages;
      });
    const first = yield* install("node_modules");
    const second = yield* install("app/node_modules");
    const shared = path.join(root, "shared");
    yield* Effect.sync(() => NodeFS.symlinkSync(outside, shared, "junction"));

    // One became a link to somewhere else after it was measured, so none is deleted.
    assert.throws(() => removeRebuildableFolders([first, second, shared]), /not a folder in this/);
    for (const packages of [first, second])
      assert.deepEqual(NodeFS.readdirSync(packages).sort(), ["dep", "linked"]);
    assert.equal(NodeFS.readFileSync(path.join(first, "dep", "index.js"), "utf8"), "dep");
    assert.deepEqual(NodeFS.readdirSync(outside), ["entry"]);

    removeRebuildableFolders([first, second]);
    assert.deepEqual(NodeFS.readdirSync(root).sort(), ["app", "shared"]);
    assert.deepEqual(NodeFS.readdirSync(path.join(root, "app")), []);
    assert.equal(NodeFS.readFileSync(path.join(outside, "entry"), "utf8"), "outside");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
