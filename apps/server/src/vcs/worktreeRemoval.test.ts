// @effect-diagnostics nodeBuiltinImport:off -- a folder is held open the way another program does it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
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
import {
  removeWorktreeContents,
  runWorktreeContentsRemoval,
  WORKTREE_IN_USE_EXIT_CODE,
} from "./worktreeContentsWorker.ts";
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

/** A worktree with files and a link out of it, on a disk that `isFull` says has no free block. */
const makeFullDisk = Effect.fn("makeFullDisk")(function* (isFull: (folder: string) => boolean) {
  const root = NodeFS.realpathSync(
    yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-full-"))),
      (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
    ),
  );
  const worktreePath = NodePath.join(root, "worktree");
  const outside = NodePath.join(root, "outside");
  const files = [".git", "README.md", "build/out.txt", "src/index.ts"];
  for (const file of files.map((name) => NodePath.join(worktreePath, name))) {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, "content");
  }
  NodeFS.mkdirSync(outside);
  NodeFS.writeFileSync(NodePath.join(outside, "kept"), "outside");
  NodeFS.symlinkSync(outside, NodePath.join(worktreePath, "src", "shared"), "junction");

  const fs = process.getBuiltinModule("node:fs");
  const { mkdirSync, mkdtempSync } = fs;
  const needBlock = (folder: string) => {
    if (isFull(folder))
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  };
  const spies = [
    vi.spyOn(fs, "mkdirSync").mockImplementation((folder, options) => {
      needBlock(String(folder));
      return mkdirSync(folder, options);
    }),
    vi.spyOn(fs, "mkdtempSync").mockImplementation((prefix) => {
      needBlock(String(prefix));
      return mkdtempSync(prefix);
    }),
  ];
  const { exitCode } = process;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const spy of spies) spy.mockRestore();
      process.exitCode = exitCode;
    }),
  );
  return {
    root,
    worktreePath,
    /** What the removal must leave when it does not finish. */
    assertUntouched: () => {
      for (const file of files)
        assert.equal(NodeFS.readFileSync(NodePath.join(worktreePath, file), "utf8"), "content");
      assert.equal(NodeFS.realpathSync(NodePath.join(worktreePath, "src", "shared")), outside);
      assert.deepEqual(NodeFS.readdirSync(root).toSorted(), ["outside", "worktree"]);
    },
    outside,
  };
});

it.effect.each([
  ["from the start", () => true],
  ["partway", (folder: string) => /removing-[^/\\]+[/\\]./.test(folder)],
] as const)(
  "removes a worktree on a disk that is full %s, but not what it links to",
  ([, isFull]) =>
    Effect.gen(function* () {
      const { root, worktreePath, outside } = yield* makeFullDisk(isFull);

      removeWorktreeContents(worktreePath);

      assert.deepEqual(NodeFS.readdirSync(root), ["outside"]);
      assert.equal(NodeFS.readFileSync(NodePath.join(outside, "kept"), "utf8"), "outside");
    }).pipe(Effect.scoped),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || !holdsFolders)(
  "loses nothing when the disk fills during a removal that cannot finish",
  () =>
    Effect.gen(function* () {
      const { worktreePath, assertUntouched } = yield* makeFullDisk((folder) =>
        /removing-[^/]+\/./.test(folder),
      );
      const build = NodePath.join(worktreePath, "build");
      NodeFS.chmodSync(build, 0o555);

      removeWorktreeContents(worktreePath);
      const { exitCode } = process;
      NodeFS.chmodSync(build, 0o755);

      assert.equal(exitCode, WORKTREE_IN_USE_EXIT_CODE);
      assertUntouched();
    }).pipe(Effect.scoped),
);

it.effect("keeps a file written while a worktree on a full disk was looked through", () =>
  Effect.gen(function* () {
    const { worktreePath, assertUntouched } = yield* makeFullDisk(() => true);
    const { renameSync } = NodeFS;
    const written = NodePath.join(worktreePath, "src", "new.ts");
    const spy = vi
      .spyOn(process.getBuiltinModule("node:fs"), "renameSync")
      .mockImplementationOnce((from, to) => {
        NodeFS.writeFileSync(written, "new work");
        renameSync(from, to);
      });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));

    assert.throws(() => removeWorktreeContents(worktreePath), /new\.ts' was written during/);

    assert.equal(NodeFS.readFileSync(written, "utf8"), "new work");
    assertUntouched();
  }).pipe(Effect.scoped),
);

it.effect("keeps both copies of a file written again after a full disk stopped its move", () =>
  Effect.gen(function* () {
    const readme = "README.md";
    let written = "";
    let worktree = "";
    const { root, worktreePath } = yield* makeFullDisk((folder) => {
      if (!/removing-[^/\\]+[/\\]src$/.test(folder)) return false;
      if (written === "")
        NodeFS.writeFileSync((written = NodePath.join(worktree, readme)), "new work");
      return true;
    });
    worktree = worktreePath;

    assert.throws(() => removeWorktreeContents(worktreePath), /could not put back/);

    assert.equal(NodeFS.readFileSync(written, "utf8"), "new work");
    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.equal(NodeFS.readFileSync(NodePath.join(root, aside, readme), "utf8"), "content");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(worktreePath, "src/index.ts"), "utf8"),
      "content",
    );
  }).pipe(Effect.scoped),
);

/** Fails one call of a `node:fs` function, or replaces its answer, until the test ends. */
const spyOnFs = Effect.fn("spyOnFs")(function* (
  name: "chmodSync" | "existsSync" | "linkSync" | "readFileSync" | "renameSync" | "rmSync",
  answer: (target: string, ...rest: ReadonlyArray<unknown>) => unknown,
) {
  const fs = process.getBuiltinModule("node:fs");
  const real = fs[name] as (...args: ReadonlyArray<unknown>) => unknown;
  const spy = vi
    .spyOn(fs, name)
    .mockImplementation(
      ((...args: ReadonlyArray<unknown>) =>
        answer(String(args[0]), ...args.slice(1)) ?? real(...args)) as never,
    );
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
});
const refuseWith = (code: string) => {
  throw Object.assign(new Error(`${code}: refused`), { code });
};

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || !holdsFolders)(
  "puts a whole worktree back, modes too, however early the disk filled",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        yield* Effect.acquireRelease(
          Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-full-"))),
          (folder) => Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
        ),
      );
      const fs = process.getBuiltinModule("node:fs");
      const { mkdirSync, rmdirSync } = fs;
      let free = Infinity;
      const spies = [
        vi.spyOn(fs, "mkdirSync").mockImplementation((folder, options) => {
          if (!NodeFS.existsSync(folder) && --free < 0) {
            free = 0;
            refuseWith("ENOSPC");
          }
          return mkdirSync(folder, options);
        }),
        vi.spyOn(fs, "rmdirSync").mockImplementation((folder) => {
          rmdirSync(folder);
          free += 1;
        }),
      ];
      const { exitCode } = process;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const spy of spies) spy.mockRestore();
          process.exitCode = exitCode;
        }),
      );
      const modes: Record<string, number> = {
        a: 0o750,
        "a/deep": 0o700,
        "a/deep/er": 0o755,
        b: 0o711,
        empty: 0o555,
        // Moves last and is the deepest, so the disk can fill once all the others have left.
        ".git/1/2/3/4/held": 0o555,
      };
      const list = (folder: string) =>
        NodeFS.readdirSync(folder, { recursive: true })
          .map(String)
          .toSorted()
          .map((name) => {
            const stat = NodeFS.statSync(NodePath.join(folder, name));
            return `${name} ${(stat.mode & 0o777).toString(8)}`;
          });
      for (let blocks = 0; blocks <= 8; blocks++) {
        free = Infinity;
        const worktreePath = NodePath.join(root, `worktree-${blocks}`);
        for (const folder of Object.keys(modes)) {
          NodeFS.mkdirSync(NodePath.join(worktreePath, folder), { recursive: true });
          if (folder !== "empty")
            NodeFS.writeFileSync(NodePath.join(worktreePath, folder, "file"), folder);
        }
        for (const [folder, mode] of Object.entries(modes))
          NodeFS.chmodSync(NodePath.join(worktreePath, folder), mode);
        const before = list(worktreePath);
        free = blocks;
        process.exitCode = undefined;

        removeWorktreeContents(worktreePath);

        assert.equal(process.exitCode, WORKTREE_IN_USE_EXIT_CODE, `${blocks} free`);
        assert.deepEqual(list(worktreePath), before, `${blocks} free`);
        NodeFS.chmodSync(NodePath.join(worktreePath, ".git/1/2/3/4/held"), 0o755);
      }
      assert.isFalse(NodeFS.readdirSync(root).some((entry) => entry.includes(".removing-")));
    }).pipe(Effect.scoped),
);

it.effect("keeps both copies when a folder is made again as its old one is put back", () =>
  Effect.gen(function* () {
    const { root, worktreePath } = yield* makeFullDisk(() => false);
    const source = NodePath.join(worktreePath, "src");
    const moved = NodePath.join("src", "index.ts");
    yield* spyOnFs("renameSync", (from, to) => {
      // `.git` goes last, so `src` has left by now.
      if (from === NodePath.join(worktreePath, ".git")) refuseWith("EXDEV");
      if (to === source) {
        NodeFS.mkdirSync(source);
        NodeFS.writeFileSync(NodePath.join(source, "index.ts"), "new work");
      }
      return undefined;
    });

    assert.throws(() => removeWorktreeContents(worktreePath), /could not put back/);

    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.equal(NodeFS.readFileSync(NodePath.join(worktreePath, moved), "utf8"), "new work");
    assert.equal(NodeFS.readFileSync(NodePath.join(root, aside, moved), "utf8"), "content");
    assert.isTrue(NodeFS.existsSync(NodePath.join(worktreePath, "README.md")));
  }).pipe(Effect.scoped),
);

it.effect.each(["EBUSY", "EACCES", "EXDEV"])(
  "never moves a worktree as one piece when a file refuses with %s",
  (code) =>
    Effect.gen(function* () {
      const { worktreePath, assertUntouched } = yield* makeFullDisk(() => false);
      yield* spyOnFs("renameSync", (from) =>
        from === NodePath.join(worktreePath, "src", "index.ts") ? refuseWith(code) : undefined,
      );

      if (code === "EXDEV") assert.throws(() => removeWorktreeContents(worktreePath), /EXDEV/);
      else removeWorktreeContents(worktreePath);

      assertUntouched();
    }).pipe(Effect.scoped),
);

for (const { full, atRoot } of [
  { full: false, atRoot: false },
  { full: true, atRoot: false },
  { full: true, atRoot: true },
]) {
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    `keeps a bind mount (disk full: ${full}, at the worktree root: ${atRoot})`,
    () =>
      Effect.gen(function* () {
        const { worktreePath, assertUntouched } = yield* makeFullDisk(() => full);
        const mounts = "/proc/self/mountinfo";
        const mount = atRoot ? worktreePath : `${worktreePath}/my\\040data`;
        yield* spyOnFs("existsSync", (target) => (target === mounts ? true : undefined));
        yield* spyOnFs("readFileSync", (target) =>
          target === mounts ? `36 35 98:0 / ${mount} rw - ext4 /dev/root rw\n` : undefined,
        );

        assert.throws(() => removeWorktreeContents(worktreePath), /is a mount point/);

        assertUntouched();
      }).pipe(Effect.scoped),
  );
}

const SUBVOLUME = "app/node_modules";
/**
 * Makes `app/node_modules` act as a Btrfs subvolume that holds a second one: each has its own
 * device number, and no file can be renamed or hard-linked out of it.
 */
const makeSubvolume = Effect.fn("makeSubvolume")(function* (input: {
  readonly isFull?: (folder: string) => boolean;
  /** What is mounted, given where the subvolume is now. */
  readonly mounts?: (subvolume: string) => ReadonlyArray<string>;
  readonly mountAtOpen?: (folder: string) => boolean;
  readonly onRename?: (from: string, worktreePath: string) => void;
}) {
  const made = yield* makeFullDisk(input.isFull ?? (() => false));
  const { root, worktreePath, outside } = made;
  const subvolume = NodePath.join(worktreePath, SUBVOLUME);
  const files = ["pkg/index.js", "nested/old.js"];
  for (const file of files) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(subvolume, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(subvolume, file), "content");
  }
  NodeFS.symlinkSync(outside, NodePath.join(subvolume, "pkg", "linked"));
  const volumeOf = (target: string) =>
    /\/(?:app\/node_modules\/nested|empty-snapshot)(?:\/|$)/.test(target)
      ? 2
      : /\/app\/node_modules(?:\/|$)/.test(target)
        ? 1
        : 0;
  const fs = process.getBuiltinModule("node:fs");
  const { lstatSync } = fs;
  const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((target: string, options?: object) => {
    const stat = lstatSync(target, options);
    if (stat) stat.dev = Number(stat.dev) + volumeOf(target);
    return stat;
  }) as typeof fs.lstatSync);
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  // Only the folder a subvolume was made as is one, so whatever leaves it reaches another device.
  const leaves = (from: string) => volumeOf(NodePath.dirname(from)) !== 0;
  yield* spyOnFs("linkSync", (from) => (leaves(from) ? refuseWith("EXDEV") : undefined));
  yield* spyOnFs("renameSync", (from) => {
    if (leaves(from)) refuseWith("EXDEV");
    input.onRename?.(from, worktreePath);
    return undefined;
  });
  yield* spyOnFs("readFileSync", (target) => {
    const fd = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(target)?.[1];
    if (fd && input.mountAtOpen?.(NodeFS.readlinkSync(`/proc/self/fd/${fd}`)))
      return "mnt_id:\t999999\n";
    if (target !== "/proc/self/mountinfo") return undefined;
    const folder = NodeFS.readdirSync(root)
      .map((name) => NodePath.join(root, name, SUBVOLUME))
      .find((candidate) => NodeFS.existsSync(NodePath.join(candidate, "pkg")));
    return (input.mounts?.(folder ?? subvolume) ?? [])
      .map((mount) => `36 35 0:31 / ${mount} rw - btrfs /dev/sda rw\n`)
      .join("");
  });
  return {
    ...made,
    subvolume,
    assertUntouched: () => {
      made.assertUntouched();
      for (const file of files)
        assert.equal(NodeFS.readFileSync(NodePath.join(subvolume, file), "utf8"), "content");
      assert.equal(NodeFS.realpathSync(NodePath.join(subvolume, "pkg", "linked")), outside);
      assert.equal(NodeFS.readFileSync(NodePath.join(outside, "kept"), "utf8"), "outside");
    },
  };
});

const onLinux = it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux");

for (const full of [false, true]) {
  onLinux(
    `removes a worktree with Btrfs subvolumes, but not what they link to (disk full: ${full})`,
    () =>
      Effect.gen(function* () {
        const { root, worktreePath, outside } = yield* makeSubvolume({ isFull: () => full });
        if (!full) {
          // A read-only snapshot refuses a new mode, but an empty one can still be removed.
          const snapshot = NodePath.join(worktreePath, "empty-snapshot");
          NodeFS.mkdirSync(snapshot);
          yield* spyOnFs("chmodSync", (target) =>
            target === snapshot ? refuseWith("EROFS") : undefined,
          );
        }

        removeWorktreeContents(worktreePath);

        assert.deepEqual(NodeFS.readdirSync(root), ["outside"]);
        assert.equal(NodeFS.readFileSync(NodePath.join(outside, "kept"), "utf8"), "outside");
      }).pipe(Effect.scoped),
  );

  onLinux(`keeps what is mounted inside a Btrfs subvolume (disk full: ${full})`, () =>
    Effect.gen(function* () {
      const { worktreePath, assertUntouched } = yield* makeSubvolume({
        isFull: () => full,
        mounts: (subvolume) => [NodePath.join(subvolume, "pkg")],
      });

      assert.throws(() => removeWorktreeContents(worktreePath), /pkg' is a mount point/);

      assertUntouched();
    }).pipe(Effect.scoped),
  );
}

onLinux("keeps what is mounted inside a Btrfs subvolume just before it moves", () =>
  Effect.gen(function* () {
    let mounted = false;
    const { worktreePath, assertUntouched } = yield* makeSubvolume({
      onRename: (from) => {
        if (from.endsWith(`/${SUBVOLUME}`)) mounted = true;
      },
      mounts: (subvolume) => (mounted ? [NodePath.join(subvolume, "pkg")] : []),
    });

    assert.throws(() => removeWorktreeContents(worktreePath), /pkg' is a mount point/);

    assertUntouched();
  }).pipe(Effect.scoped),
);

onLinux("stops deletion at a mount added after moving a Btrfs subvolume", () =>
  Effect.gen(function* () {
    let mounted = false;
    const { root, worktreePath } = yield* makeSubvolume({
      onRename: (from, tree) => {
        if (from === NodePath.join(tree, ".git")) mounted = true;
      },
      mountAtOpen: (folder) => mounted && folder.endsWith(`/${SUBVOLUME}/pkg`),
    });

    assert.throws(() => removeWorktreeContents(worktreePath), /pkg' is a mount point/);

    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.equal(
      NodeFS.readFileSync(NodePath.join(root, aside, SUBVOLUME, "pkg", "index.js"), "utf8"),
      "content",
    );
  }).pipe(Effect.scoped),
);

onLinux("puts a moved Btrfs subvolume back when a later file cannot move", () =>
  Effect.gen(function* () {
    const { worktreePath, assertUntouched } = yield* makeSubvolume({
      // `.git` moves last, so the subvolume is already aside.
      onRename: (from, tree) => {
        if (from === NodePath.join(tree, ".git")) refuseWith("EXDEV");
      },
    });

    assert.throws(() => removeWorktreeContents(worktreePath), /EXDEV/);

    assertUntouched();
  }).pipe(Effect.scoped),
);

onLinux("keeps a moved Btrfs subvolume aside when a newer folder took its place", () =>
  Effect.gen(function* () {
    const { root, worktreePath, subvolume } = yield* makeSubvolume({
      onRename: (from, tree) => {
        if (from !== NodePath.join(tree, ".git")) return;
        NodeFS.mkdirSync(NodePath.join(tree, SUBVOLUME), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(tree, SUBVOLUME, "fresh.js"), "newer");
        refuseWith("EXDEV");
      },
    });

    assert.throws(() => removeWorktreeContents(worktreePath), /could not put back/);

    assert.deepEqual(NodeFS.readdirSync(subvolume), ["fresh.js"]);
    assert.isTrue(NodeFS.existsSync(NodePath.join(worktreePath, "src", "index.ts")));
    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.isTrue(NodeFS.existsSync(NodePath.join(root, aside, SUBVOLUME, "pkg", "index.js")));
  }).pipe(Effect.scoped),
);

it.effect.each(["read-only Git object", "loaded DLL"] as const)(
  "removes a worktree when Electron's recursive delete refuses a hard link to a %s",
  (file) =>
    Effect.gen(function* () {
      const { root, worktreePath, outside } = yield* makeFullDisk(() => false);
      const cached = NodePath.join(outside, "kept");
      if (file === "read-only Git object") NodeFS.chmodSync(cached, 0o444);
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(cached, 0o644)));
      const mode = NodeFS.statSync(cached).mode;
      const relative = NodePath.join("build", file === "loaded DLL" ? "lib.dll" : "object");
      NodeFS.linkSync(cached, NodePath.join(worktreePath, relative));
      yield* spyOnFs("rmSync", (target) =>
        target.startsWith(`${worktreePath}.removing-`) &&
        NodeFS.existsSync(NodePath.join(target, relative))
          ? refuseWith("EPERM")
          : undefined,
      );

      removeWorktreeContents(worktreePath);

      assert.deepEqual(NodeFS.readdirSync(root), ["outside"]);
      assert.equal(NodeFS.readFileSync(cached, "utf8"), "outside");
      assert.equal(NodeFS.statSync(cached).mode, mode);
    }).pipe(Effect.scoped),
);

it.effect("keeps a worktree on a full disk that has a protected file", () =>
  Effect.gen(function* () {
    const { worktreePath, assertUntouched } = yield* makeFullDisk(() => true);
    yield* spyOnFs("chmodSync", (target) =>
      target === NodePath.join(worktreePath, "src", "index.ts") ? refuseWith("EPERM") : undefined,
    );

    removeWorktreeContents(worktreePath);

    assert.equal(process.exitCode, WORKTREE_IN_USE_EXIT_CODE);
    assertUntouched();
  }).pipe(Effect.scoped),
);

it.effect("names itself in the mark, and puts a .git link whose target is gone back first", () =>
  Effect.gen(function* () {
    const { root, worktreePath } = yield* makeFullDisk(() => false);
    const mark = NodePath.join(root, "t3-removing");
    const gitFile = NodePath.join(worktreePath, ".git");
    NodeFS.rmSync(gitFile);
    NodeFS.symlinkSync(NodePath.join(root, "gone"), gitFile, "junction");
    const fs = process.getBuiltinModule("node:fs");
    const { rmdirSync } = fs;
    const returned: string[] = [];
    let marked = "";
    let failed = false;
    const spy = vi.spyOn(fs, "rmdirSync").mockImplementation((folder, options) => {
      if (folder !== worktreePath) return rmdirSync(folder, options);
      failed = true;
      marked = NodeFS.readFileSync(mark, "utf8");
      refuseWith("EBUSY");
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    yield* spyOnFs("renameSync", (from) => {
      if (failed) returned.push(NodePath.basename(from));
      return undefined;
    });

    removeWorktreeContents(worktreePath, [], { mark, pid: process.pid, workerStart: "now" });

    const { aside, ...owner } = JSON.parse(marked);
    assert.isTrue(String(aside).startsWith(`${worktreePath}.removing-`));
    assert.deepEqual(owner, { pid: process.pid, start: "now" });
    assert.equal(returned[0], ".git");
    assert.isTrue(NodeFS.lstatSync(gitFile).isSymbolicLink());
    assert.deepEqual(NodeFS.readdirSync(root).toSorted(), ["outside", "worktree"]);
  }).pipe(Effect.scoped),
);

it.effect("keeps a file written just before the worker puts the older one back", () =>
  Effect.gen(function* () {
    const { root, worktreePath } = yield* makeFullDisk(() => false);
    const readme = NodePath.join(worktreePath, "README.md");
    let failed = false;
    const writeNew = (to: unknown) => {
      if (failed && to === readme && !NodeFS.existsSync(readme))
        NodeFS.writeFileSync(readme, "new work");
      return undefined;
    };
    yield* spyOnFs("linkSync", (_from, to) => writeNew(to));
    yield* spyOnFs("renameSync", (from, to) => {
      if (from === NodePath.join(worktreePath, ".git")) {
        failed = true;
        refuseWith("EXDEV");
      }
      return writeNew(to);
    });

    assert.throws(() => removeWorktreeContents(worktreePath), /could not put back/);

    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.equal(NodeFS.readFileSync(readme, "utf8"), "new work");
    assert.equal(NodeFS.readFileSync(NodePath.join(root, aside, "README.md"), "utf8"), "content");
  }).pipe(Effect.scoped),
);

it.effect("ends its error with where the files it could not put back are", () =>
  Effect.gen(function* () {
    const { root, worktreePath } = yield* makeFullDisk(() => false);
    yield* spyOnFs("renameSync", (from) => {
      if (from !== NodePath.join(worktreePath, ".git")) return undefined;
      NodeFS.writeFileSync(NodePath.join(worktreePath, "README.md"), "new work");
      throw new Error("long ".repeat(1000));
    });
    let stderr = "";
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => write.mockRestore()));

    runWorktreeContentsRemoval(worktreePath, {
      mark: NodePath.join(root, "t3-removing"),
      pid: process.pid,
      workerStart: null,
    });

    const aside = NodeFS.readdirSync(root).find((entry) => entry.includes(".removing-"))!;
    assert.equal(process.exitCode, 1);
    assert.equal(
      stderr.trim().split("\n").at(-1),
      `Files of this worktree are still in: ${NodePath.join(root, aside)}`,
    );
  }).pipe(Effect.scoped),
);

it.layer(layerTest)("removeLinkedWorktree on a full disk", (it) => {
  it.effect.each([
    { has: "an edit", force: false, refusal: "contains modified or untracked files" },
    { has: "a new file", force: false, refusal: "contains modified or untracked files" },
    { has: "a lock", force: true, refusal: "cannot remove a locked working tree" },
    { has: "another identity", force: true, refusal: "is not the working tree to remove" },
    { has: "nothing to lose", force: false, refusal: null },
  ])("checks a worktree with $has before the folder is touched", ({ has, force, refusal }) =>
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      const command = (cwd: string, args: string[]) =>
        git.execute({ operation: "worktree-removal-test", cwd, args });
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "worktree-removal-" }),
      );
      const repo = NodePath.join(root, "repo");
      const outside = NodePath.join(root, "outside");
      const worktreePath = NodePath.join(root, "worktree");
      const fullDisk = NodePath.join(root, "full-disk.cjs");
      yield* fileSystem.writeFileString(
        fullDisk,
        `const fs = process.getBuiltinModule("node:fs");
fs.mkdtempSync = () => {
  fs.writeFileSync(${JSON.stringify(NodePath.join(root, "was-full"))}, "");
  throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
};`,
      );
      yield* fileSystem.makeDirectory(outside);
      yield* fileSystem.writeFileString(NodePath.join(outside, "kept"), "outside");
      yield* fileSystem.makeDirectory(repo);
      yield* fileSystem.writeFileString(NodePath.join(repo, "file.txt"), "content");
      yield* fileSystem.writeFileString(NodePath.join(repo, ".gitignore"), "linked\n");
      yield* command(repo, ["init", "-b", "main"]);
      yield* command(repo, ["config", "user.email", "removal@example.test"]);
      yield* command(repo, ["config", "user.name", "Removal test"]);
      yield* command(repo, ["add", "."]);
      yield* command(repo, ["commit", "-m", "initial"]);
      yield* command(repo, ["worktree", "add", "-b", "full", worktreePath]);
      NodeFS.symlinkSync(outside, NodePath.join(worktreePath, "linked"), "junction");
      const changed = NodePath.join(worktreePath, has === "a new file" ? "new.txt" : "file.txt");
      if (has === "an edit" || has === "a new file")
        yield* fileSystem.writeFileString(changed, "new work");
      if (has === "a lock") yield* command(repo, ["worktree", "lock", worktreePath]);

      const result = yield* removeLinkedWorktree({
        operation: "worktree-removal-test",
        cwd: repo,
        worktreePath,
        force,
        ...(has === "another identity" ? { identity: "another" } : {}),
        execute: git.execute,
        run: (args) => command(repo, [...args]),
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...(yield* HostProcess.Environment),
          NODE_OPTIONS: `--require=${JSON.stringify(fullDisk)}`,
        }),
        Effect.result,
      );

      assert.equal(yield* fileSystem.readFileString(NodePath.join(outside, "kept")), "outside");
      assert.equal(yield* fileSystem.exists(NodePath.join(root, "was-full")), refusal === null);
      assert.equal(yield* fileSystem.exists(worktreePath), refusal !== null);
      assert.isFalse(NodeFS.readdirSync(root).some((entry) => entry.includes(".removing-")));
      if (refusal === null) {
        assert.isTrue(Result.isSuccess(result));
        return;
      }
      assert.include(Result.isFailure(result) ? result.failure.message : "", refusal);
      assert.equal(
        yield* fileSystem.readFileString(changed),
        has === "an edit" || has === "a new file" ? "new work" : "content",
      );
    }).pipe(Effect.scoped),
  );
});
