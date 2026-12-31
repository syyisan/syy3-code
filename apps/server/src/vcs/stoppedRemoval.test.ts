// @effect-diagnostics nodeBuiltinImport:off -- the tests act as other programs at exact moments.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { processStart } from "../process/processStart.ts";
import { isRegisteredAdminDir, REMOVAL_MARK, undoStoppedRemoval } from "./worktreeRemoval.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, link: vi.fn(actual.link), lstat: vi.fn(actual.lstat) };
});

const isWindows = HostProcess.Platform.defaultValue() === "win32";
const enforcesModes = !isWindows && process.getuid?.() !== 0;

const write = (file: string, contents: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, contents);
};
const read = (file: string) => NodeFS.readFileSync(file, "utf8");
const modeOf = (folder: string) => NodeFS.statSync(folder).mode & 0o777;

/** A repository's worktree whose removal stopped, with `aside` holding what had moved. */
const stopped = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "stopped-removal-" }),
  );
  const repository = NodePath.join(root, "repo");
  const worktree = NodePath.join(root, "worktree");
  const adminDir = NodePath.join(repository, ".git", "worktrees", "worktree");
  const aside = `${worktree}.removing-abc123`;
  const mark = NodePath.join(adminDir, REMOVAL_MARK);
  write(NodePath.join(adminDir, "gitdir"), `${NodePath.join(worktree, ".git")}\n`);
  write(NodePath.join(worktree, ".git"), `gitdir: ${adminDir}\n`);
  NodeFS.mkdirSync(aside);
  NodeFS.writeFileSync(mark, aside);
  return { root, repository, worktree, adminDir, aside, mark, fileSystem };
});

const childProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["-e", "console.log('up'); setInterval(() => {}, 1000)"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    await new Promise((resolve) => child.stdout.once("data", resolve));
    const stop = () => {
      child.kill();
      return exited;
    };
    return { pid: child.pid!, stop };
  }),
  ({ stop }) => Effect.promise(stop),
);

it.live.each(["once", "without end"] as const)(
  "loses no file that reaches the moved folder after it was listed, %s",
  (arrives) =>
    Effect.gen(function* () {
      const { worktree, adminDir, aside, mark, fileSystem } = yield* stopped;
      write(NodePath.join(aside, "src", "old.txt"), "old");
      NodeFS.mkdirSync(NodePath.join(worktree, "src"));
      let written = 0;
      const arrive = (folder: string) => {
        if (folder !== NodePath.join(aside, "src")) return;
        if (arrives === "once" && written > 0) return;
        NodeFS.writeFileSync(NodePath.join(folder, `late-${written++}.txt`), "late");
      };
      yield* undoStoppedRemoval(worktree, adminDir).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readDirectoryEntries: (folder) =>
            fileSystem
              .readDirectoryEntries(folder)
              .pipe(Effect.tap(() => Effect.sync(() => arrive(folder)))),
        }),
      );
      assert.equal(read(NodePath.join(worktree, "src", "old.txt")), "old");
      assert.equal(read(NodePath.join(worktree, "src", "late-0.txt")), "late");
      if (arrives === "once") assert.isFalse(NodeFS.existsSync(aside));
      else {
        assert.equal(read(NodePath.join(aside, "src", `late-${written - 1}.txt`)), "late");
        // Found again by the next undo, once nothing writes there any more.
        assert.isTrue(NodeFS.existsSync(mark));
        yield* undoStoppedRemoval(worktree, adminDir);
        assert.isFalse(NodeFS.existsSync(aside));
      }
      assert.isFalse(NodeFS.existsSync(mark));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("moves a folder whose kind the file system does not list", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, fileSystem } = yield* stopped;
    write(NodePath.join(aside, "whole", "a.txt"), "a");
    write(NodePath.join(aside, "split", "b.txt"), "b");
    NodeFS.mkdirSync(NodePath.join(worktree, "split"));
    yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readDirectoryEntries: (folder) =>
          fileSystem
            .readDirectoryEntries(folder)
            .pipe(Effect.map((entries) => entries.map(({ name }) => ({ name, type: "Unknown" })))),
      }),
    );
    assert.equal(read(NodePath.join(worktree, "whole", "a.txt")), "a");
    assert.equal(read(NodePath.join(worktree, "split", "b.txt")), "b");
    assert.isFalse(NodeFS.existsSync(aside));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps a moved Btrfs subvolume whole when a newer folder took its place", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, mark, fileSystem } = yield* stopped;
    write(NodePath.join(aside, "src", "work.ts"), "not committed");
    const subvolume = NodePath.join(aside, "app", "node_modules");
    write(NodePath.join(subvolume, "old.js"), "older");
    write(NodePath.join(worktree, "app", "node_modules", "fresh.js"), "newer");
    yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        lstat: (target) =>
          fileSystem
            .lstat(target)
            .pipe(
              Effect.map((info) => (target === subvolume ? { ...info, dev: info.dev + 1n } : info)),
            ),
      }),
    );
    assert.equal(read(NodePath.join(worktree, "src", "work.ts")), "not committed");
    assert.deepEqual(NodeFS.readdirSync(NodePath.join(worktree, "app", "node_modules")), [
      "fresh.js",
    ]);
    assert.equal(read(NodePath.join(subvolume, "old.js")), "older");
    assert.isFalse(NodeFS.existsSync(mark));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("knows its folder on Windows when the mark spells it in another case", () =>
  Effect.gen(function* () {
    const { root, worktree, adminDir, aside, mark } = yield* stopped;
    const spelled = NodePath.join(root, "WORKTREE.removing-abc123");
    NodeFS.renameSync(aside, spelled);
    write(NodePath.join(spelled, "moved.txt"), "moved");
    NodeFS.writeFileSync(mark, spelled);
    yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    assert.equal(read(NodePath.join(worktree, "moved.txt")), "moved");
    assert.isFalse(NodeFS.existsSync(spelled));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("has nothing to undo when the removal finishes while its process is looked for", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, mark, fileSystem } = yield* stopped;
    NodeFS.writeFileSync(mark, JSON.stringify({ aside, pid: process.pid, start: "earlier" }));
    yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        readFileString: (file, encoding) =>
          fileSystem.readFileString(file, encoding).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (file !== mark) return;
                for (const folder of [aside, worktree, adminDir])
                  NodeFS.rmSync(folder, { recursive: true });
              }),
            ),
          ),
      }),
    );
    assert.isFalse(NodeFS.existsSync(worktree));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

/** Lets the undo look at the worker again: each look also reads the real process table. */
const nextCheck = TestClock.adjust("100 millis").pipe(
  Effect.andThen(Effect.promise(() => processStart(process.pid))),
);
const untilDone = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  nextCheck.pipe(
    Effect.repeat({ until: () => fiber.pollUnsafe() !== undefined }),
    Effect.andThen(Fiber.join(fiber)),
  );

it.effect("waits for a removal that still runs, and undoes it once its process is gone", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, mark } = yield* stopped;
    write(NodePath.join(aside, "moved.txt"), "moved");
    const worker = yield* childProcess;
    const start = yield* Effect.promise(() => processStart(worker.pid));
    NodeFS.writeFileSync(mark, JSON.stringify({ aside, pid: worker.pid, start }));

    const undo = yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* nextCheck.pipe(Effect.repeat({ times: 10 }));
    assert.isFalse(NodeFS.existsSync(NodePath.join(worktree, "moved.txt")));
    assert.isTrue(NodeFS.existsSync(mark));

    yield* Effect.promise(worker.stop);
    yield* untilDone(undo);
    assert.equal(read(NodePath.join(worktree, "moved.txt")), "moved");
    assert.isFalse(NodeFS.existsSync(mark));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses, and changes nothing, while a removal keeps running", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, mark } = yield* stopped;
    write(NodePath.join(aside, "moved.txt"), "moved");
    const start = yield* Effect.promise(() => processStart(process.pid));
    NodeFS.writeFileSync(mark, JSON.stringify({ aside, pid: process.pid, start }));

    const undo = yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    const error = yield* untilDone(undo);

    assert.instanceOf(error, PlatformError.PlatformError);
    assert.include(error.message, "still removing this worktree");
    assert.equal(read(NodePath.join(aside, "moved.txt")), "moved");
    assert.isTrue(NodeFS.existsSync(mark));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not take a later process with the worker's number for the worker", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, mark } = yield* stopped;
    write(NodePath.join(aside, "moved.txt"), "moved");
    NodeFS.writeFileSync(mark, JSON.stringify({ aside, pid: process.pid, start: "earlier" }));
    yield* undoStoppedRemoval(worktree, adminDir);
    assert.equal(read(NodePath.join(worktree, "moved.txt")), "moved");
    assert.isFalse(NodeFS.existsSync(aside));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["a link", "a file"] as const)(
  "leaves %s in the moved folder's place alone, and is not stuck on it",
  (replacement) =>
    Effect.gen(function* () {
      const { root, worktree, adminDir, aside, mark } = yield* stopped;
      const outside = NodePath.join(root, "outside");
      write(NodePath.join(outside, "theirs.txt"), "theirs");
      NodeFS.rmdirSync(aside);
      if (replacement === "a link") NodeFS.symlinkSync(outside, aside, "junction");
      else NodeFS.writeFileSync(aside, "theirs");

      yield* undoStoppedRemoval(worktree, adminDir);

      assert.equal(read(NodePath.join(outside, "theirs.txt")), "theirs");
      assert.deepEqual(NodeFS.readdirSync(worktree), [".git"]);
      assert.isDefined(NodeFS.lstatSync(aside, { throwIfNoEntry: false }));
      assert.isFalse(NodeFS.existsSync(mark));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["with hard links", "without hard links"] as const)(
  "keeps a file written just before the older one returns, %s",
  (links) =>
    Effect.gen(function* () {
      const { worktree, adminDir, aside, fileSystem } = yield* stopped;
      const target = NodePath.join(worktree, "notes.txt");
      write(NodePath.join(aside, "notes.txt"), "old");
      write(NodePath.join(aside, "other.txt"), "other");
      const link = vi.mocked(NodeFSP.link);
      const real = link.getMockImplementation()!;
      const writeNew = () => {
        if (!NodeFS.existsSync(target)) NodeFS.writeFileSync(target, "new");
      };
      link.mockImplementation(async (from, to) => {
        if (to === target) writeNew();
        if (links === "without hard links")
          throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
        return await real(from, to);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => link.mockImplementation(real)));

      yield* undoStoppedRemoval(worktree, adminDir).pipe(
        // Where a plain rename would go ahead, the file appears right before it.
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          rename: (from, to) =>
            Effect.sync(() => to === target && writeNew()).pipe(
              Effect.andThen(fileSystem.rename(from, to)),
            ),
        }),
      );

      assert.equal(read(target), "new");
      assert.equal(read(NodePath.join(aside, "notes.txt")), "old");
      assert.equal(read(NodePath.join(worktree, "other.txt")), "other");
      assert.deepEqual(NodeFS.readdirSync(aside), ["notes.txt"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("finishes moving a file whose earlier return stopped between its two steps", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside } = yield* stopped;
    write(NodePath.join(aside, "file.txt"), "content");
    NodeFS.linkSync(NodePath.join(aside, "file.txt"), NodePath.join(worktree, "file.txt"));
    yield* undoStoppedRemoval(worktree, adminDir);
    assert.equal(read(NodePath.join(worktree, "file.txt")), "content");
    assert.isFalse(NodeFS.existsSync(aside));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("never copies a file into place, where a stop would leave part of it", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside } = yield* stopped;
    write(NodePath.join(aside, "big.txt"), "content");
    const { ino } = NodeFS.statSync(NodePath.join(aside, "big.txt"), { bigint: true });
    const link = vi.mocked(NodeFSP.link);
    const real = link.getMockImplementation()!;
    link.mockImplementation(async () => {
      throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => link.mockImplementation(real)));
    yield* undoStoppedRemoval(worktree, adminDir);
    const target = NodePath.join(worktree, "big.txt");
    assert.equal(NodeFS.statSync(target, { bigint: true }).ino, ino);
    assert.equal(read(target), "content");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("keeps both files on a file system that numbers every file 0", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside } = yield* stopped;
    write(NodePath.join(aside, "notes.txt"), "old");
    write(NodePath.join(worktree, "notes.txt"), "new");
    const lstat = vi.mocked(NodeFSP.lstat);
    const real = lstat.getMockImplementation()!;
    lstat.mockImplementation((async (...args: Parameters<typeof NodeFSP.lstat>) => {
      const stat = await real(...args);
      return Object.assign(stat, { ino: typeof stat.ino === "bigint" ? 0n : 0 });
    }) as typeof NodeFSP.lstat);
    yield* Effect.addFinalizer(() => Effect.sync(() => lstat.mockImplementation(real)));
    yield* undoStoppedRemoval(worktree, adminDir);
    assert.equal(read(NodePath.join(worktree, "notes.txt")), "new");
    assert.equal(read(NodePath.join(aside, "notes.txt")), "old");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("returns a link as a link", () =>
  Effect.gen(function* () {
    const { root, worktree, adminDir, aside } = yield* stopped;
    const outside = NodePath.join(root, "outside");
    write(NodePath.join(outside, "kept"), "outside");
    NodeFS.symlinkSync(outside, NodePath.join(aside, "shared"), "junction");
    yield* undoStoppedRemoval(worktree, adminDir);
    assert.isTrue(NodeFS.lstatSync(NodePath.join(worktree, "shared")).isSymbolicLink());
    assert.equal(read(NodePath.join(worktree, "shared", "kept")), "outside");
    assert.isFalse(NodeFS.existsSync(aside));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!enforcesModes)("puts files back between two read-only folders", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside } = yield* stopped;
    const [from, to] = [aside, worktree].map((side) => NodePath.join(side, "held"));
    write(NodePath.join(from!, "moved.txt"), "moved");
    write(NodePath.join(to!, "stayed.txt"), "stayed");
    NodeFS.chmodSync(from!, 0o555);
    NodeFS.chmodSync(to!, 0o555);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const folder of [from!, to!])
          if (NodeFS.existsSync(folder)) NodeFS.chmodSync(folder, 0o755);
      }),
    );

    yield* undoStoppedRemoval(worktree, adminDir);

    assert.equal(read(NodePath.join(to!, "moved.txt")), "moved");
    assert.equal(modeOf(to!), 0o555);
    assert.isFalse(NodeFS.existsSync(aside));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!enforcesModes)("leaves a read-only folder read-only when it cannot move", () =>
  Effect.gen(function* () {
    const { worktree, adminDir, aside, mark, fileSystem } = yield* stopped;
    const held = NodePath.join(aside, "held");
    NodeFS.mkdirSync(held);
    NodeFS.chmodSync(held, 0o555);

    yield* undoStoppedRemoval(worktree, adminDir).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        rename: (from) =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "Busy",
              module: "FileSystem",
              method: "rename",
              pathOrDescriptor: from,
            }),
          ),
      }),
      Effect.flip,
    );

    assert.equal(modeOf(held), 0o555);
    // The next undo tries again.
    assert.isTrue(NodeFS.existsSync(mark));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("takes only the repository's own admin folder for the worktree as its own", () =>
  Effect.gen(function* () {
    const { root, repository, worktree, adminDir } = yield* stopped;
    const registered = (input: Partial<Parameters<typeof isRegisteredAdminDir>[0]>) =>
      isRegisteredAdminDir({ adminDir, worktreePath: worktree, repository, ...input });
    const inside = NodePath.join(repository, "packages", "web");
    NodeFS.mkdirSync(inside, { recursive: true });
    assert.isTrue(yield* registered({}));
    assert.isTrue(yield* registered({ repository: inside }));

    // Another worktree of the repository, and a folder that only says it is this one's.
    assert.isFalse(yield* registered({ worktreePath: repository }));
    const forged = NodePath.join(root, "forged", "worktrees", "worktree");
    write(NodePath.join(forged, "gitdir"), `${NodePath.join(worktree, ".git")}\n`);
    assert.isFalse(yield* registered({ adminDir: forged }));

    // A bare repository and one of its worktrees as the project's folder.
    const bare = NodePath.join(root, "bare.git");
    const bareAdmin = NodePath.join(bare, "worktrees", "worktree");
    write(NodePath.join(bare, "HEAD"), "ref: refs/heads/main\n");
    NodeFS.mkdirSync(NodePath.join(bare, "objects"));
    write(NodePath.join(bareAdmin, "gitdir"), `${NodePath.join(worktree, ".git")}\n`);
    write(NodePath.join(bareAdmin, "commondir"), "../..\n");
    assert.isTrue(yield* registered({ adminDir: bareAdmin, repository: bare }));
    NodeFS.writeFileSync(NodePath.join(worktree, ".git"), `gitdir: ${bareAdmin}\n`);
    assert.isTrue(yield* registered({ adminDir: bareAdmin, repository: worktree }));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
