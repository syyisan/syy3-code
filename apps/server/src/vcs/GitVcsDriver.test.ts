// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink cannot create a Windows junction.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import { assert, it } from "@effect/vitest";

import {
  CheckpointRef,
  GitCommandError,
  type VcsError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as ServerConfig from "../config.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const layerGitContract = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(layerServerConfig),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerGitCaptureContract = Layer.merge(
  layerGitContract,
  ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

const makeCaptureStore = Effect.fn("test.makeCaptureStore")(function* (
  driver: VcsDriver.VcsDriver["Service"],
  cwd: string,
) {
  const repository = yield* driver.detectRepository(cwd);
  if (repository === null) return yield* Effect.die("Expected a test Git repository");
  const handle = { kind: repository.kind, repository, driver };
  return yield* CheckpointStore.make.pipe(
    Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
      get: () => Effect.succeed(driver),
      detect: () => Effect.succeed(handle),
      resolve: () => Effect.succeed(handle),
    }),
  );
});

type GitContractError = GitCommandError | PlatformError.PlatformError;

runVcsDriverContractSuite<GitVcsDriver.GitVcsDriver, GitContractError>({
  name: "Git",
  kind: "git",
  layer: layerGitContract,
  fixture: {
    createRepo: (cwd) =>
      Effect.gen(function* () {
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
      }),
    writeFile: (cwd, relativePath, contents) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absolutePath = path.join(cwd, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
        yield* fileSystem.writeFileString(absolutePath, contents);
      }),
    trackFile: (cwd, relativePath) => runGit(cwd, ["add", relativePath]),
    commit: (cwd, message) => runGit(cwd, ["commit", "-m", message]),
    ignorePath: (cwd, pattern) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), `${pattern}\n`);
      }),
  },
});

it.effect.each([
  {
    fetchUrl: "https://github.com/pingdotgg/t3code.git",
    pushUrl: "git@github.com:octocat/t3code.git",
    lineEnding: "\n",
  },
  { fetchUrl: "../team repos/shared.git", pushUrl: "../team repos/push.git", lineEnding: "\n" },
  {
    fetchUrl: " ../team repos/shared (fetch) [blob:none].git ",
    pushUrl: "../team repos/push (push).git\t",
    lineEnding: "\r\n",
  },
])(
  "lists the fetch and push URLs of a partial clone remote (%j)",
  ({ fetchUrl, pushUrl, lineEnding }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-partial-clone-remotes-",
      });
      const process = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            process.run(input).pipe(
              Effect.map((result) => ({
                ...result,
                stdout: result.stdout.replace(/\r?\n/g, lineEnding),
              })),
            ),
        }),
      );
      yield* runGit(cwd, ["init"]);
      yield* runGit(cwd, ["remote", "add", "origin", fetchUrl]);
      yield* runGit(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
      yield* runGit(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* runGit(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);

      const result = yield* driver.listRemotes(cwd);
      assert.deepEqual(result.remotes, [
        {
          name: "origin",
          url: fetchUrl,
          pushUrl: Option.some(pushUrl),
          isPrimary: true,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("reclaims index refresh files a crashed server left behind", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stale-refresh-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* runGit(cwd, ["init"]);
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "content\n");
    yield* runGit(cwd, ["add", "file.txt"]);
    const now = 1_800_000_000;
    yield* TestClock.setTime(now * 1000);
    // No process can have this id, so its server is gone.
    const copy = path.join(cwd, ".git", "index.t3-refresh-4294967295-1");
    for (const file of [copy, `${copy}.lock`]) {
      yield* fileSystem.writeFileString(file, "");
      yield* fileSystem.utimes(file, now - 48 * 3600, now - 48 * 3600);
    }

    yield* driver.statusDetailsLocal(cwd);
    yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/stale-refresh/turn/1"),
    });

    const names = yield* fileSystem.readDirectory(path.join(cwd, ".git"));
    assert.deepStrictEqual(
      names.filter((name) => name.includes("t3-refresh")),
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("reclaims only abandoned index refresh files beside a linked worktree's index", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stale-refresh-linked-" });
    const repository = path.join(root, "repository");
    const cwd = path.join(root, "linked");
    yield* fileSystem.makeDirectory(repository);
    yield* runGit(repository, ["init"]);
    yield* runGit(repository, ["config", "user.email", "test@test.com"]);
    yield* runGit(repository, ["config", "user.name", "Test"]);
    yield* runGit(repository, ["commit", "--allow-empty", "-m", "initial"]);
    yield* runGit(repository, ["worktree", "add", "--detach", cwd]);
    const now = 1_800_000_000;
    yield* TestClock.setTime(now * 1000);
    const adminDir = path.join(repository, ".git", "worktrees", "linked");
    // A copy in use has the index's old mtime, so only its name says that it is new.
    const inUse = `index.t3-refresh-${now * 1000 - 1000}-1-1`;
    const crashed = `index.t3-refresh-${(now - 48 * 3600) * 1000}-1-1`;
    for (const name of [inUse, crashed, `${crashed}.lock`, "index.t3-refresh"]) {
      const file = path.join(adminDir, name);
      yield* fileSystem.writeFileString(file, "");
      yield* fileSystem.utimes(file, now - 48 * 3600, now - 48 * 3600);
    }

    yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/stale-refresh-linked/turn/1"),
    });

    const names = yield* fileSystem.readDirectory(adminDir);
    assert.deepStrictEqual(
      names.filter((name) => name.includes("t3-refresh")),
      [inUse],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("filterIgnoredPaths treats leading-colon paths literally and preserves ./ prefixes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-filter-ignored-pathspec-",
    });
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    yield* runGit(cwd, ["init"]);
    yield* fileSystem.writeFileString(
      path.join(cwd, ".gitignore"),
      ":ignored\nshadow\nplain.log\n",
    );

    const kept = yield* driver.filterIgnoredPaths(cwd, [
      ":ignored",
      ":shadow",
      ":(foo)",
      "keep.ts",
      "plain.log",
      "./plain.log",
    ]);
    assert.deepEqual(kept, [":shadow", ":(foo)", "keep.ts"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("repository detection waits as long as any other Git command for a slow Git", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-detect-timeout-" });
    const process = yield* VcsProcess.VcsProcess;
    const timeouts: Array<number | undefined> = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.operation === "GitVcsDriver.detectRepository") timeouts.push(input.timeoutMs);
          return process.run(input);
        },
      }),
    );
    yield* runGit(cwd, ["init"]);

    assert.notStrictEqual(yield* driver.detectRepository(cwd), null);
    assert.deepStrictEqual(timeouts, [undefined]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Forking the server for every git call stalls its event loop in proportion to its RSS.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "runs git from the process launcher instead of forking the server",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const result = yield* driver.execute({
        operation: "GitVcsDriver.test.parentPid",
        cwd: process.cwd(),
        args: ["-c", "alias.parent-pid=!awk '{print $4}' /proc/$PPID/stat", "parent-pid"],
      });

      assert.match(result.stdout.trim(), /^[1-9]\d*$/);
      assert.notStrictEqual(Number(result.stdout.trim()), process.pid);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provideMerge(VcsProcess.layer),
          // The server's spawner stack, as server.ts builds it.
          Layer.provide(ProcessLauncher.layerServer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

interface CaptureIndexChange {
  readonly git: Effect.Success<ReturnType<typeof makeCheckpointFixture>>["git"];
  readonly write: (
    relativePath: string,
    contents: string,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly checkpointRef: CheckpointRef;
  readonly gitWithIndex: (
    indexFile: string,
    args: ReadonlyArray<string>,
  ) => ReturnType<Effect.Success<ReturnType<typeof makeCheckpointFixture>>["git"]>;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cwd: string;
}

const makeCheckpointFixture = Effect.fn("makeCheckpointFixture")(function* (
  driver: Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = (args: ReadonlyArray<string>) =>
    driver.execute({ operation: "checkpoint-test", cwd, args });
  yield* git(["init"]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "initial\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
  yield* git(["add", "."]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
  return { git, checkpointRef };
});

// A capture whose environment names no home, as Windows may, also asks Git where its global
// attributes are. Naming one keeps the commands a test counts the same everywhere.
const withHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(HostProcess.Environment, (env) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...env, HOME: env.HOME ?? "/home/test" }),
    ),
  );

it.effect.each(["interrupt", "timeout", "success"] as const)(
  "checkpoint bulk staging cleans operation-owned packs after $0 and can retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bulk-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const originalCheckpoint = (yield* git(["rev-parse", checkpointRef])).stdout;
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      const originalHead = (yield* git(["rev-parse", "HEAD"])).stdout;
      yield* git(["config", "core.bigFileThreshold", "1m"]);
      // Git streams into a bulk pack only a file it need not convert; Git for Windows defaults to CRLF.
      yield* git(["config", "core.autocrlf", "false"]);
      const crypto = yield* SecureRandom.SecureRandom;
      const payload = yield* crypto.randomBytes(2 * 1024 * 1024);
      yield* fs.writeFile(path.join(cwd, "a-media.bin"), payload);

      // Git keeps bulk-checkin's pack open while the next path's clean filter runs.
      // The socket is a barrier, not a race against the speed of compression.
      const connected = Promise.withResolvers<NodeNet.Socket>();
      const sockets = new Set<NodeNet.Socket>();
      let released = false;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            // Windows reports a filter process that exits as a connection reset.
            socket.on("error", () => undefined);
            connected.resolve(socket);
            // Git can run the filter again while refreshing the staged entry.
            if (released) socket.end();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      const filter = path.join(sandbox, "filter.cjs");
      yield* fs.writeFileString(
        filter,
        `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.resume(); process.stdin.resume(); s.on('end', () => process.exit(0));`,
      );
      yield* git(["config", "filter.barrier.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.barrier.required", "true"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "z-gate filter=barrier\n");
      yield* fs.writeFileString(path.join(cwd, "z-gate"), "gate\n");
      const sharedPack = path.join(cwd, ".git/objects/pack/tmp_pack_other_operation");
      yield* fs.writeFileString(sharedPack, "owned by another Git operation");
      let objectDirectory = path.join(cwd, ".git/objects");
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("add") && input.env?.GIT_OBJECT_DIRECTORY)
              objectDirectory = input.env.GIT_OBJECT_DIRECTORY;
            return liveProcess.run(input);
          },
        }),
      );
      const fiber = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      const socket = yield* Effect.promise(() => connected.promise).pipe(
        Effect.raceFirst(
          Fiber.join(fiber).pipe(
            Effect.flatMap((result) =>
              Exit.isFailure(result)
                ? Effect.failCause(result.cause)
                : Effect.die("capture ended before the filter connected"),
            ),
          ),
        ),
      );
      // With batch fsync (Windows and macOS) Git may open the pack in a nested temporary store.
      const packs = (yield* fs.readDirectory(objectDirectory, { recursive: true })).filter(
        (name) =>
          path.basename(name).startsWith("tmp_pack_") &&
          path.basename(name) !== "tmp_pack_other_operation",
      );
      assert.strictEqual(packs.length, 1);
      assert.isAbove(
        Number((yield* fs.stat(path.join(objectDirectory, packs[0]!))).size),
        1024 * 1024,
      );
      // An overlapping capture publishes the same large blob while the first
      // still owns an unfinished pack. Its objects/ref must survive either exit.
      const concurrentRef = CheckpointRef.make("refs/t3/checkpoints/concurrent");
      const concurrentDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            liveProcess.run({ ...input, args: ["-c", "filter.barrier.clean=cat", ...input.args] }),
        }),
      );
      yield* concurrentDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef: concurrentRef });
      const concurrentOid = (yield* git(["rev-parse", concurrentRef])).stdout;
      const sharedPackNames = (yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"))).sort();
      const packName = sharedPackNames.find((name) => name.endsWith(".pack"));
      assert.isDefined(packName);
      const sharedPackBytes = yield* fs.readFile(path.join(cwd, ".git/objects/pack", packName!));
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else if (stop === "timeout") yield* TestClock.adjust("30 seconds");
      released = true;
      socket.end();
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else if (stop === "timeout") {
        assert.isTrue(Exit.isSuccess(result));
        if (Exit.isSuccess(result)) {
          assert.isTrue(Exit.isFailure(result.value));
          if (Exit.isFailure(result.value)) {
            const error = Cause.findErrorOption(result.value.cause);
            assert.isTrue(Option.isSome(error) && error.value._tag === "VcsProcessTimeoutError");
          }
        }
      } else assert.isTrue(Exit.isSuccess(result) && Exit.isSuccess(result.value));
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"))).sort(),
        sharedPackNames,
      );
      assert.deepEqual(
        yield* fs.readFile(path.join(cwd, ".git/objects/pack", packName!)),
        sharedPackBytes,
      );
      assert.strictEqual((yield* git(["rev-parse", concurrentRef])).stdout, concurrentOid);
      assert.isFalse(yield* fs.exists(path.join(objectDirectory, packs[0]!)));
      assert.isFalse(yield* fs.exists(objectDirectory));
      assert.strictEqual(yield* fs.readFileString(sharedPack), "owned by another Git operation");
      if (stop !== "success")
        assert.strictEqual((yield* git(["rev-parse", checkpointRef])).stdout, originalCheckpoint);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      assert.strictEqual((yield* git(["rev-parse", "HEAD"])).stdout, originalHead);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, "a-media.bin")), payload);

      yield* git(["config", "filter.barrier.clean", "cat"]);
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(yield* fs.exists(objectDirectory));
      const blob = (yield* git(["hash-object", "a-media.bin"])).stdout.trim();
      assert.strictEqual(
        (yield* git(["rev-parse", `${checkpointRef}:a-media.bin`])).stdout.trim(),
        blob,
      );
      yield* fs.remove(sharedPack);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  (["interrupt", "timeout"] as const).flatMap((stop) => [
    { stop, during: "working tree" as const },
    // The filter finds the merge-base diff through /proc.
    ...(HostProcess.Platform.defaultValue() === "linux"
      ? [{ stop, during: "branch totals" as const }]
      : []),
  ]),
)(
  "status scan $stop during $during removes the Git LFS temp files its clean filters wrote",
  ({ stop, during }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-status-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "status-lfs-test", cwd, args });
      yield* git(["init", "--initial-branch=main"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "committed data\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial"]);
      const mergeBase = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      if (during === "branch totals") {
        yield* git(["checkout", "-b", "topic"]);
        yield* fs.writeFileString(path.join(cwd, "topic.txt"), "topic\n");
        yield* git(["add", "topic.txt"]);
        yield* git(["commit", "-m", "topic"]);
        yield* git(["config", "branch.topic.gh-merge-base", "main"]);
      }
      const lfsTmp = path.join(cwd, ".git/lfs/tmp");
      yield* fs.makeDirectory(lfsTmp, { recursive: true });
      yield* fs.writeFileString(path.join(lfsTmp, "owned-by-another-git-lfs"), "in use");

      const connected = Promise.withResolvers<void>();
      const sockets = new Set<NodeNet.Socket>();
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            // Stopping the filter resets its connection on Windows.
            socket.on("error", () => undefined);
            connected.resolve();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      // Like git-lfs clean: copy the content into <lfs.storage>/tmp while hashing. A killed filter strands it.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          // Pass through every other run, so only the merge-base diff blocks.
          `let pid = process.ppid, target = ${during === "working tree"};`,
          "for (let i = 0; i < 4 && !target && pid > 1; i++) {",
          "  try {",
          `    target = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes(${JSON.stringify(mergeBase)});`,
          "    pid = Number(fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ')[1]);",
          "  } catch { break; }",
          "}",
          "if (!target) { process.stdin.pipe(process.stdout); return; }",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, Buffer.alloc(1024 * 1024));",
          `const s = require('node:net').connect(${address.port}, '127.0.0.1');`,
          "s.resume(); process.stdin.resume();",
          "s.on('close', () => process.exit(0));",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      // An unchanged file with a new mtime makes Git run the clean filter again to compare it,
      // but the index refresh then saves its stat data; a modified file is hashed by every diff.
      if (during === "working tree") yield* fs.utimes(path.join(cwd, "weights.npz"), 0, 0);
      else yield* fs.writeFileString(path.join(cwd, "weights.npz"), "modified data\n");

      const fiber = yield* driver
        .statusDetailsLocal(cwd, { includeBranchChanges: during === "branch totals" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => connected.promise);
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else yield* TestClock.adjust("30 seconds");
      yield* Fiber.await(fiber);

      assert.sameMembers(yield* fs.readDirectory(lfsTmp), ["owned-by-another-git-lfs"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["interrupt", "timeout"] as const)(
  "checkpoint staging $0 removes the Git LFS temp files its clean filter wrote",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const lfsTmp = path.join(cwd, ".git/lfs/tmp");
      yield* fs.makeDirectory(lfsTmp, { recursive: true });
      const otherOperation = path.join(lfsTmp, "owned-by-another-git-lfs");
      yield* fs.writeFileString(otherOperation, "another git-lfs process is hashing this");

      const connected = Promise.withResolvers<void>();
      const sockets = new Set<NodeNet.Socket>();
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            socket.on("error", () => undefined);
            connected.resolve();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      // Like git-lfs clean: copy the content into <lfs.storage>/tmp while hashing, and only
      // move or remove that copy once hashing finishes. A killed filter strands it.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, Buffer.alloc(1024 * 1024));",
          `const s = require('node:net').connect(${address.port}, '127.0.0.1');`,
          "s.resume(); process.stdin.resume();",
          "s.on('close', () => process.exit(0));",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.lfs-standin.required", "true"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "large untracked data\n");

      const fiber = yield* driver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => connected.promise);
      const laterOperation = path.join(lfsTmp, "started-during-capture");
      yield* fs.writeFileString(laterOperation, "another git-lfs process started later");
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else yield* TestClock.adjust("30 seconds");
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else assert.isTrue(Exit.isSuccess(result) && Exit.isFailure(result.value));

      assert.sameMembers(yield* fs.readDirectory(lfsTmp), [
        "owned-by-another-git-lfs",
        "started-during-capture",
      ]);
      assert.strictEqual(
        yield* fs.readFileString(otherOperation),
        "another git-lfs process is hashing this",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const checkpointLfsStorageCases = [
  { configuredStorage: undefined, prepared: false },
  { configuredStorage: undefined, prepared: true },
  ...[
    "lfs objects\u00a0",
    " lfs objects",
    ...(HostProcess.Platform.defaultValue() === "win32" ? [] : ["lfs objects "]),
  ].map((configuredStorage) => ({ configuredStorage, prepared: false })),
];

/** Fails `git add` as the staging deadline would while `state.timeOut` is set. */
const makeDriverTimingOut = Effect.fnUntraced(function* (state: { timeOut: boolean }) {
  const live = yield* VcsProcess.VcsProcess;
  return yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) =>
        state.timeOut && input.args.includes("add") && (input.timeoutMs ?? 30_000) <= 30_000
          ? Effect.fail(
              new VcsProcessTimeoutError({
                operation: input.operation,
                command: "git",
                cwd: input.cwd,
                timeoutMs: 30_000,
              }),
            )
          : live.run(input),
    }),
  );
});

it.effect.each(checkpointLfsStorageCases)(
  "checkpoint staging moves Git LFS objects into configured storage $configuredStorage (prepared after a timeout: $prepared)",
  ({ configuredStorage, prepared }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const state = { timeOut: false };
      const driver = yield* makeDriverTimingOut(state);
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      // Like git-lfs clean: hash through <lfs.storage>/tmp, then move the copy into objects.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "const content = fs.readFileSync(0);",
          "const oid = require('node:crypto').createHash('sha256').update(content).digest('hex');",
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          "const dir = storage + '/objects/' + oid.slice(0, 2) + '/' + oid.slice(2, 4);",
          "fs.mkdirSync(dir, { recursive: true });",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, content);",
          "fs.renameSync(storage + '/tmp/' + process.pid, dir + '/' + oid);",
          "process.stdout.write('oid sha256:' + oid + '\\n');",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.lfs-standin.required", "true"]);
      if (configuredStorage !== undefined) yield* git(["config", "lfs.storage", configuredStorage]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "large untracked data\n");
      // Older than the index, so Git trusts its stat data instead of filtering it again.
      yield* fs.utimes(path.join(cwd, "weights.npz"), 1_700_000_000, 1_700_000_000);

      if (prepared) {
        const jobs: Array<Effect.Effect<void, VcsError>> = [];
        state.timeOut = true;
        yield* Effect.flip(
          driver.checkpoints.captureCheckpoint({
            cwd,
            checkpointRef,
            onStagingTimeout: (job) => jobs.push(job),
          }),
        );
        yield* jobs[0]!;
        state.timeOut = false;
      }
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const pointer = yield* git(["show", `${checkpointRef}:weights.npz`]);
      const oid = pointer.stdout.trim().slice("oid sha256:".length);
      const storage = path.join(cwd, ".git", configuredStorage ?? "lfs");
      assert.strictEqual(
        yield* fs.readFileString(
          path.join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid),
        ),
        "large untracked data\n",
      );
      assert.isFalse(yield* fs.exists(path.join(storage, "tmp")));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint restore smudges Git LFS objects when lfs.storage ends with a space",
  (ctx) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const lfs = yield* driver.execute({
        operation: "checkpoint-test",
        cwd: sandbox,
        args: ["lfs", "version"],
        allowNonZeroExit: true,
      });
      if (lfs.exitCode !== 0) return ctx.skip("Install git-lfs to run this test.");
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["lfs", "install", "--local"]);
      // Last in the config, git-lfs 3.6 trims the space unless T3's own -c entries follow it.
      yield* driver.execute({
        operation: "checkpoint-test",
        cwd,
        args: ["config", "--remove-section", "lfs"],
        allowNonZeroExit: true,
      });
      yield* git(["config", "lfs.storage", "cache "]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs -text\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "large untracked data\n");

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* fs.remove(path.join(cwd, "weights.npz"));
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.strictEqual(
        yield* fs.readFileString(path.join(cwd, "weights.npz")),
        "large untracked data\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture fails instead of dropping Git LFS objects it cannot list", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-checkpoint-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    // A file where git-lfs keeps its objects makes the store unreadable without being absent.
    const filter = path.join(sandbox, "lfs-clean.cjs");
    yield* fs.writeFileString(
      filter,
      [
        "const fs = require('node:fs');",
        `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
        "fs.readFileSync(0);",
        "fs.mkdirSync(storage, { recursive: true });",
        "fs.writeFileSync(storage + '/objects', 'not a directory');",
        "process.stdout.write('pointer\\n');",
      ].join("\n"),
    );
    // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
    yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
    yield* git(["config", "filter.lfs-standin.required", "true"]);
    yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
    yield* fs.writeFileString(path.join(cwd, "weights.npz"), "large untracked data\n");

    const result = yield* driver.checkpoints
      .captureCheckpoint({ cwd, checkpointRef })
      .pipe(Effect.exit);

    const error = Exit.isFailure(result) ? Cause.findErrorOption(result.cause) : Option.none();
    assert.isTrue(
      Option.isSome(error) &&
        error.value._tag === "VcsCheckpointStorageError" &&
        error.value.stage === "publish",
    );
    const ref = yield* driver.execute({
      operation: "checkpoint-test",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", checkpointRef],
      allowNonZeroExit: true,
    });
    assert.strictEqual(ref.exitCode, 1);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["failure", "interrupt"] as const)(
  "checkpoint publication $0 preserves existing refs and permits retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-publish-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const previous = (yield* git(["show-ref"])).stdout;
      yield* fs.writeFileString(path.join(cwd, "new.txt"), "new checkpoint content\n");
      const published = yield* Deferred.make<void>();
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (source, destination) =>
            fs.link(source, destination).pipe(
              Effect.andThen(Deferred.succeed(published, undefined)),
              Effect.andThen(
                stop === "interrupt"
                  ? Effect.never
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "BadResource",
                        module: "FileSystem",
                        method: "link",
                      }),
                    ),
              ),
            ),
        }),
      );
      const fiber = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(published);
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else {
        assert.isTrue(Exit.isSuccess(result) && Exit.isFailure(result.value));
        if (Exit.isSuccess(result) && Exit.isFailure(result.value)) {
          const error = Cause.findErrorOption(result.value.cause);
          assert.isTrue(
            Option.isSome(error) &&
              error.value._tag === "VcsCheckpointStorageError" &&
              error.value.stage === "publish",
          );
        }
      }
      assert.strictEqual((yield* git(["show-ref"])).stdout, previous);
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(cwd, ".git/objects"))).filter((name) =>
          name.startsWith("tmp_objdir-t3-checkpoint-"),
        ),
        [],
      );
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:new.txt`])).stdout,
        "new checkpoint content\n",
      );
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { stop: "before git restore spawns", gate: "restore", index: "staged", file: "later\n" },
  { stop: "after git restore ran", gate: "clean", index: "head", file: "unstaged\n" },
] as const)(
  "checkpoint restore interrupted $stop leaves the $index index",
  ({ gate, index, file }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-interrupt-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "later\n");
      yield* git(["add", "file.txt"]);
      const stagedTree = (yield* git(["write-tree"])).stdout;
      const entered = yield* Deferred.make<void>();
      const gatedDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            input.operation === "GitVcsDriver.checkpoints.restoreCheckpoint" &&
            input.args.includes(gate)
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : liveProcess.run(input),
        }),
      );
      const fiber = yield* gatedDriver.checkpoints
        .restoreCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      const result = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));

      assert.strictEqual(
        (yield* git(["write-tree"])).stdout,
        index === "head" ? (yield* git(["rev-parse", "HEAD^{tree}"])).stdout : stagedTree,
      );
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "file.txt")), file);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint publication falls back to rename where hardlinks are unavailable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-publish-no-links-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.bigFileThreshold", "1m"]);
    yield* fs.writeFile(path.join(cwd, "media.bin"), yield* crypto.randomBytes(2 * 1024 * 1024));
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        link: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "link",
            }),
          ),
      }),
    );
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    const files = yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"));
    assert.isTrue(files.some((name) => name.endsWith(".pack")));
    assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
    assert.match((yield* git(["count-objects", "-v"])).stdout, /^garbage: 0$/m);
    yield* git(["fsck", "--full"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint publication preserves Git's shared object directory permissions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-publish-shared-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.shared", cwd, args });
      yield* git(["init", "--shared=0660"]);
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/shared");
      yield* fs.writeFileString(path.join(cwd, "shared.txt"), "new shared object\n");
      const blob = (yield* git(["hash-object", "-w", "shared.txt"])).stdout.trim();
      const directory = path.join(cwd, ".git/objects", blob.slice(0, 2));
      const expectedMode = (yield* fs.stat(directory)).mode & 0o7777;
      yield* fs.remove(directory, { recursive: true });
      assert.isFalse(yield* fs.exists(directory));
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual((yield* fs.stat(directory)).mode & 0o7777, expectedMode);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// it.live: removal waits between attempts, and leftovers are aged by the real clock.
it.live("checkpoint capture clears scratch files that were locked or left behind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const plainDriver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-locked-scratch-" });
    const { checkpointRef } = yield* makeCheckpointFixture(plainDriver, cwd);
    const objects = path.join(cwd, ".git", "objects");
    const now = yield* Clock.currentTimeMillis;
    const hour = 60 * 60_000;
    const oldIndex = path.join(cwd, ".git", `t3-checkpoint-index-t${now - 2 * hour}-gone`);
    const recentIndex = path.join(cwd, ".git", `t3-checkpoint-index-t${now}-live`);
    const oldObjects = path.join(objects, "tmp_objdir-t3-checkpoint-gone");
    const recentObjects = path.join(objects, "tmp_objdir-t3-checkpoint-live");
    yield* fs.makeDirectory(oldObjects);
    yield* fs.makeDirectory(recentObjects);
    yield* fs.writeFileString(path.join(recentObjects, "pack"), "still written");
    for (const file of [oldIndex, recentIndex]) yield* fs.writeFileString(file, "");
    const age = (now - 2 * hour) / 1000;
    const preparation = Effect.fnUntraced(function* (name: string, extra: ReadonlyArray<string>) {
      const directory = path.join(cwd, ".git", `t3-checkpoint-prep-${name}`);
      yield* fs.makeDirectory(path.join(directory, "worktree"), { recursive: true });
      for (const file of ["index", ...extra]) {
        yield* fs.writeFileString(path.join(directory, file), "");
        yield* fs.utimes(path.join(directory, file), age, age);
      }
      yield* fs.utimes(path.join(directory, "worktree"), age, age);
      yield* fs.utimes(directory, age, age);
      return directory;
    });
    yield* preparation("killed", ["index.lock"]);
    // Another server is still writing this one's index.
    const livePreparation = yield* preparation("live", []);
    yield* fs.writeFileString(path.join(livePreparation, "index"), "still written");
    const unknownPreparation = yield* preparation("unknown", ["notes.txt"]);
    // The live store's folder looks old, but a file in it does not.
    for (const file of [oldIndex, recentIndex, oldObjects, recentObjects]) {
      yield* fs.utimes(file, (now - 2 * hour) / 1000, (now - 2 * hour) / 1000);
    }

    const locked = new Set<string>();
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        remove: (target, options) => {
          const first = target.includes("tmp_objdir-t3-checkpoint-") && !locked.has(target);
          locked.add(target);
          return first && target !== oldObjects
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Busy",
                  module: "FileSystem",
                  method: "remove",
                }),
              )
            : fs.remove(target, options);
        },
      }),
    );
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    const scratch = [
      ...(yield* fs.readDirectory(path.join(cwd, ".git"))),
      ...(yield* fs.readDirectory(objects)),
    ].filter((name) => /^(?:t3-checkpoint-(?:index|prep)-|tmp_objdir-)/.test(name));
    assert.sameMembers(
      scratch,
      [recentIndex, recentObjects, livePreparation, unknownPreparation].map((file) =>
        path.basename(file),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture ignores an inherited object directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-inherited-objects-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const unrelated = path.join(sandbox, "unrelated");
    yield* git(["init", "--bare", unrelated]);
    const unrelatedObjects = path.join(unrelated, "objects");
    // VcsProcess clears inherited selectors from git children; only the driver sees this one.
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        GIT_OBJECT_DIRECTORY: unrelatedObjects,
      }),
    );
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.deepEqual(
      (yield* fs.readDirectory(unrelatedObjects)).filter(
        (name) => name !== "info" && name !== "pack",
      ),
      [],
    );
    yield* git(["fsck", "--full"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A file no older than the index that recorded it is racy: Git must read it, not trust its stat.
// 2100-01-01, in seconds.
const racyFileTime = 4_102_444_800;
const makeRacy = ({ fs, path, cwd }: CaptureIndexChange) =>
  fs.utimes(path.join(cwd, "nested/large.txt"), racyFileTime, racyFileTime);
const racyEdit = (context: CaptureIndexChange) =>
  context
    .write("nested/large.txt", "LINE\r\n".repeat(3 * 1024 * 1024))
    .pipe(Effect.andThen(makeRacy(context)));

// 2000-01-01, in seconds.
const backdate = ({ fs, path, cwd }: CaptureIndexChange) =>
  fs.utimes(path.join(cwd, "nested/large.txt"), 946_684_800, 946_684_800);

const trackIgnoredFileOnBranch = ({ git, write }: CaptureIndexChange) =>
  Effect.gen(function* () {
    yield* git(["switch", "--quiet", "-c", "other"]);
    yield* write(".gitignore", "tracked-but-ignored.txt\n");
    yield* write("tracked-but-ignored.txt", "tracked by HEAD\n");
    yield* git(["add", "--force", ".gitignore", "tracked-but-ignored.txt"]);
    yield* git(["commit", "--quiet", "-m", "other"]);
  });

const makeNestedRepository = ({ git }: CaptureIndexChange) =>
  git(["init", "--quiet", "nested"]).pipe(
    Effect.andThen(
      git([
        "-C",
        "nested",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@test.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "nested",
      ]),
    ),
  );

it.effect.each([
  { name: "nothing changed", reuses: true, change: () => Effect.void },
  {
    name: "an untracked file was rewritten at the same size",
    reuses: true,
    change: ({ write }: CaptureIndexChange) =>
      write("nested/large.txt", "LINE\r\n".repeat(3 * 1024 * 1024)),
  },
  {
    name: "a racy untracked file was rewritten at the same size and mtime",
    reuses: true,
    // Only whole-second mtime and size count, so nothing but Git's racy check sees the edit.
    setup: (context: CaptureIndexChange) =>
      context
        .git(["config", "core.checkStat", "minimal"])
        .pipe(
          Effect.andThen(context.git(["config", "core.trustctime", "false"])),
          Effect.andThen(makeRacy(context)),
        ),
    change: racyEdit,
  },
  {
    name: "files were added, edited and deleted",
    reuses: true,
    change: ({ fs, path, cwd, write }: CaptureIndexChange) =>
      Effect.all([
        write("nested/new.txt", "new\n"),
        write("file.txt", "edited again\n"),
        fs.remove(path.join(cwd, "nested/small.txt")),
      ]),
  },
  {
    name: "a tracked file was deleted",
    reuses: true,
    change: ({ fs, path, cwd }: CaptureIndexChange) => fs.remove(path.join(cwd, "file.txt")),
  },
  {
    name: "an untracked file became ignored",
    reuses: true,
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "nested/\n"),
  },
  {
    name: "an ignored file stopped being ignored",
    reuses: true,
    setup: ({ write }: CaptureIndexChange) =>
      write(".gitignore", "*.log\n").pipe(Effect.andThen(write("nested/build.log", "log\n"))),
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "other\n"),
  },
  {
    name: "HEAD now tracks an untracked file",
    reuses: true,
    change: ({ git }: CaptureIndexChange) =>
      git(["add", "nested/large.txt"]).pipe(Effect.andThen(git(["commit", "-m", "track"]))),
  },
  {
    name: "HEAD moved to a new branch whose commit tracks an ignored file",
    reuses: true,
    change: trackIgnoredFileOnBranch,
  },
  {
    name: "HEAD was reset past the commit tracking an ignored file",
    reuses: true,
    setup: trackIgnoredFileOnBranch,
    change: ({ git }: CaptureIndexChange) => git(["reset", "--soft", "HEAD~1"]),
  },
  {
    name: "HEAD moved to a commit that no longer tracks a captured file",
    reuses: true,
    change: ({ git }: CaptureIndexChange) =>
      git(["rm", "--quiet", "--cached", "-f", "file.txt"]).pipe(
        Effect.andThen(git(["commit", "--quiet", "-m", "drop"])),
      ),
  },
  {
    name: "the user's index flags tracked files and adds an intent-to-add entry",
    reuses: true,
    change: ({ git, write }: CaptureIndexChange) =>
      Effect.gen(function* () {
        yield* git(["update-index", "--assume-unchanged", "file.txt"]);
        yield* write("file.txt", "hidden from status\n");
        yield* write("nested/intent.txt", "intent\n");
        yield* git(["add", "--intent-to-add", "nested/intent.txt"]);
      }),
  },
  {
    name: "an untracked directory became a repository",
    reuses: true,
    change: makeNestedRepository,
  },
  {
    name: "an untracked repository lost its .git but kept its files",
    reuses: true,
    setup: makeNestedRepository,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      fs.remove(path.join(cwd, "nested/.git"), { recursive: true }),
  },
  {
    name: "an unpopulated submodule was bumped in HEAD",
    reuses: true,
    setup: ({ fs, path, cwd, git }: CaptureIndexChange) =>
      fs
        .makeDirectory(path.join(cwd, "sub"))
        .pipe(
          Effect.andThen(
            git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`]),
          ),
          Effect.andThen(git(["commit", "--quiet", "-m", "add unpopulated submodule"])),
        ),
    change: ({ git }: CaptureIndexChange) =>
      git(["update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub`]).pipe(
        Effect.andThen(git(["commit", "--quiet", "-m", "bump unpopulated submodule"])),
      ),
  },
  {
    name: "an untracked repository switched to an unborn branch",
    reuses: false,
    setup: makeNestedRepository,
    change: ({ git }: CaptureIndexChange) =>
      git(["-C", "nested", "symbolic-ref", "HEAD", "refs/heads/unborn"]),
  },
  {
    name: "an untracked file was edited under core.ignorestat",
    reuses: true,
    setup: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
    change: ({ write }: CaptureIndexChange) => write("nested/small.txt", "edited\n"),
  },
  {
    name: "HEAD now tracks a file that differs from it, under core.ignorestat",
    reuses: true,
    // The kept index takes HEAD's entry for the new path; it must not be marked assume-unchanged.
    setup: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
    change: ({ git, write }: CaptureIndexChange) =>
      Effect.gen(function* () {
        yield* write("committed.txt", "committed\n");
        yield* git(["add", "committed.txt"]);
        yield* git(["commit", "--quiet", "-m", "commit"]);
        yield* write("committed.txt", "edited after the commit\n");
      }),
  },
  {
    name: "core.ignorestat was turned on",
    reuses: false,
    change: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
  },
  {
    name: "the last of several core.attributesFile values changed its rules",
    reuses: false,
    // Git reads only the last value, as a local value overrides a global one.
    setup: ({ git, write, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        for (const name of ["attributes-first", "attributes-last"]) {
          yield* write(`.git/${name}`, "");
          yield* git(["config", "--add", "core.attributesFile", path.join(cwd, ".git", name)]);
        }
      }),
    change: ({ write }: CaptureIndexChange) => write(".git/attributes-last", "*.txt text eol=lf\n"),
  },
  {
    name: "a relative core.attributesFile changed its rules, captured from a subfolder",
    workspace: "nested",
    reuses: false,
    // Git reads a relative path from the working-tree root, not from the capture's folder.
    setup: (context: CaptureIndexChange) =>
      context.write(".git/capture-attributes", "").pipe(
        Effect.andThen(context.git(["config", "core.attributesFile", ".git/capture-attributes"])),
        // Older than the user's index, whose timestamp a rebuild keeps, so Git trusts its stat.
        Effect.andThen(backdate(context)),
      ),
    change: ({ write }: CaptureIndexChange) =>
      write(".git/capture-attributes", "*.txt text eol=lf\n"),
  },
  {
    name: "an ignored root .gitattributes changed its rules",
    reuses: false,
    setup: ({ write }: CaptureIndexChange) =>
      write(".gitignore", ".gitattributes\n").pipe(Effect.andThen(write(".gitattributes", ""))),
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "an ignored root .gitattributes changed its rules, captured from a subfolder",
    workspace: "nested",
    reuses: false,
    setup: (context: CaptureIndexChange) =>
      context
        .write(".gitignore", ".gitattributes\n")
        .pipe(
          Effect.andThen(context.write(".gitattributes", "")),
          Effect.andThen(backdate(context)),
        ),
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "its conversion attributes changed",
    reuses: false,
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "a clean filter now applies through info/attributes",
    reuses: false,
    change: ({ git, write }: CaptureIndexChange) =>
      write(".git/info/attributes", "*.txt filter=upper\n").pipe(
        Effect.andThen(git(["config", "filter.upper.clean", "tr a-z A-Z"])),
      ),
  },
  {
    name: "its conversion config changed",
    reuses: false,
    change: ({ git }: CaptureIndexChange) => git(["config", "core.autocrlf", "true"]),
  },
  {
    name: "its conversion config changed while the previous capture ran",
    reuses: false,
    during: ({ git }: CaptureIndexChange) =>
      Effect.orDie(Effect.asVoid(git(["config", "core.autocrlf", "true"]))),
    change: () => Effect.void,
  },
  {
    name: "its blobs were pruned",
    reuses: false,
    change: ({ git, checkpointRef }: CaptureIndexChange) =>
      git(["update-ref", "-d", checkpointRef]).pipe(Effect.andThen(git(["prune", "--expire=now"]))),
  },
  {
    name: "git gc repacked the repository",
    reuses: true,
    change: ({ git }: CaptureIndexChange) => git(["gc", "--quiet", "--prune=now"]),
  },
  {
    name: "the kept index is corrupt",
    reuses: false,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(cwd, ".git", "t3-checkpoint-indexes");
        for (const scope of yield* fs.readDirectory(root)) {
          for (const entry of yield* fs.readDirectory(path.join(root, scope))) {
            if (entry.startsWith("index."))
              yield* fs.writeFileString(path.join(root, scope, entry), "DIRC garbage");
          }
        }
      }),
  },
  {
    name: "the kept index is missing",
    reuses: false,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      fs.remove(path.join(cwd, ".git", "t3-checkpoint-indexes"), { recursive: true }),
  },
  {
    name: "the listing of captured paths ends early",
    reuses: false,
    cutListing: true,
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "small.txt\n"),
  },
  {
    name: "the listing of captured paths outgrows the output limit",
    reuses: true,
    longListing: true,
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "small.txt\n"),
  },
  {
    name: "a capture failed in between",
    reuses: true,
    failsBetween: true,
    change: ({ write }: CaptureIndexChange) => write("nested/small.txt", "edited\n"),
  },
  {
    name: "the kept index uses another index version",
    reuses: true,
    change: ({ gitWithIndex, fs, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(cwd, ".git", "t3-checkpoint-indexes");
        for (const scope of yield* fs.readDirectory(root)) {
          for (const entry of yield* fs.readDirectory(path.join(root, scope))) {
            if (!entry.startsWith("index.")) continue;
            const file = path.join(root, scope, entry);
            const { mtime } = yield* fs.stat(file);
            yield* gitWithIndex(file, ["update-index", "--index-version", "4"]);
            const at = Option.getOrThrow(mtime);
            yield* fs.utimes(file, at, at);
          }
        }
      }),
  },
  ...(HostProcess.Platform.defaultValue() === "win32"
    ? []
    : [
        {
          name: "an untracked file became ignored under a name that looks like a git pathspec",
          file: ":large.txt",
          reuses: true,
          change: ({ write }: CaptureIndexChange) => write(".gitignore", ":large.txt\n"),
        },
        {
          name: "an untracked file's name looks like git pathspec magic",
          file: ":(magic)",
          reuses: true,
          change: ({ write }: CaptureIndexChange) => write(":(magic)", "edited\n"),
        },
      ]),
])(
  "checkpoint capture through a kept index stages what a rebuilt index would: $name",
  ({
    file = "nested/large.txt",
    workspace = "",
    cutListing = false,
    longListing = false,
    failsBetween = false,
    reuses,
    setup,
    change,
    during,
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      let rebuilt = 0;
      let failing = false;
      let afterPublish: Effect.Effect<void> = Effect.void;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
              input.args.includes("read-tree")
            )
              rebuilt++;
            if (failing && input.args.includes("write-tree")) {
              return liveProcess.run({ ...input, args: ["not-a-git-command"] });
            }
            const onStdoutChunk = input.onStdoutChunk;
            if (cutListing && onStdoutChunk && input.args.includes("diff-tree")) {
              return liveProcess.run({
                ...input,
                onStdoutChunk: (chunk) => onStdoutChunk(chunk.subarray(0, -1)),
              });
            }
            if (longListing && input.args.includes("--raw")) {
              return liveProcess.run({ ...input, maxOutputBytes: 16 });
            }
            return input.args.includes("update-ref")
              ? liveProcess.run(input).pipe(Effect.tap(() => afterPublish))
              : liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const write = (relativePath: string, contents: string) =>
        fs.writeFileString(path.join(cwd, relativePath), contents);
      const gitWithIndex = (indexFile: string, args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "checkpoint-test",
          cwd,
          args,
          env: { GIT_INDEX_FILE: indexFile },
        });
      const context: CaptureIndexChange = {
        git,
        gitWithIndex,
        write,
        checkpointRef,
        fs,
        path,
        cwd,
      };
      yield* fs.makeDirectory(path.join(cwd, "nested"));
      yield* write(file, "line\r\n".repeat(3 * 1024 * 1024));
      yield* write("nested/small.txt", "small\n");
      if (setup !== undefined) yield* setup(context);
      const captureCwd = path.join(cwd, workspace);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      if (during !== undefined) afterPublish = during(context);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      afterPublish = Effect.void;
      if (failsBetween) {
        // An unchanged folder can reuse its tree and never reach the failing write-tree.
        yield* write("nested/small.txt", "captured by nobody\n");
        failing = true;
        yield* Effect.flip(
          driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef }),
        );
        failing = false;
      }
      rebuilt = 0;

      yield* change(context);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      // Another scope has no kept index, so it captures the way every capture used to.
      const freshRef = CheckpointRef.make("refs/t3/fresh/0");
      yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
        cwd: captureCwd,
        checkpointRef: freshRef,
      });

      assert.strictEqual(
        (yield* git(["rev-parse", `${checkpointRef}^{tree}`])).stdout,
        (yield* git(["rev-parse", `${freshRef}^{tree}`])).stdout,
      );
      assert.strictEqual(rebuilt === 0, reuses);
      yield* git(["fsck", "--connectivity-only"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { name: "2", line: "sparseCheckout = 2", sparse: true },
  { name: "hexadecimal", line: "sparseCheckout = 0x2", sparse: true },
  { name: "hexadecimal zero", line: "sparseCheckout = 0x0", sparse: false },
  { name: "octal", line: "sparseCheckout = 010", sparse: true },
  { name: "with a unit", line: "sparseCheckout = 1k", sparse: true },
  { name: "zero with a unit", line: "sparseCheckout = 0g", sparse: false },
  { name: "padded", line: 'sparseCheckout = " 1"', sparse: true },
  { name: "off", line: "sparseCheckout = Off", sparse: false },
  { name: "valueless", line: "sparseCheckout", sparse: true },
  { name: "empty", line: "sparseCheckout =", sparse: false },
  { name: "missing", line: "", sparse: false },
])("checkpoint capture reads core.sparseCheckout as Git does: $name", ({ line, sparse }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const sparseAdds: boolean[] = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (
            input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
            input.args.includes("add") &&
            !input.args.includes("-h")
          )
            sparseAdds.push(input.args.includes("--sparse"));
          return liveProcess.run(input);
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-sparse-bool-" });
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const configFile = path.join(cwd, ".git/config");
    yield* fs.writeFileString(
      configFile,
      `${yield* fs.readFileString(configFile)}[core]\n\t${line}\n`,
    );
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.deepEqual(sparseAdds, [sparse]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a capture through a kept index skips the index rebuild and its scan", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    let commands: string[] = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION) {
            // The subcommand follows the "-C <dir>" and "-c <name>=<value>" pairs.
            let index = 0;
            while (input.args[index] === "-c" || input.args[index] === "-C") index += 2;
            commands.push(input.args[index]!);
          }
          return liveProcess.run(input);
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-count-" });
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, "untracked.txt"), "untracked\n");
    yield* withHome(driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }));
    const rebuilt = commands;
    commands = [];
    yield* withHome(driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }));

    const [start, end] = [
      ["rev-parse", "log", "config"],
      ["commit-tree", "update-ref"],
    ];
    assert.deepStrictEqual(rebuilt, [...start, "read-tree", "add", "write-tree", ...end]);
    // HEAD lacks untracked.txt, so check-ignore runs.
    const staged = [...start, "diff-tree", "check-ignore", "cat-file", "add"];
    // Some Git versions rewrite the index on a no-op add, which costs a write-tree.
    assert.deepInclude(
      [
        [...staged, ...end],
        [...staged, "write-tree", ...end],
      ],
      commands,
    );

    commands = [];
    yield* fs.writeFileString(path.join(cwd, "untracked.txt"), "edited\n");
    yield* withHome(driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }));
    // The last diff-tree checks .gitattributes.
    assert.deepStrictEqual(commands, [...staged, "write-tree", "diff-tree", ...end]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { name: "a linked worktree", args: ["worktree", "add", "--detach"] },
  { name: "a clone", args: ["clone", "."] },
])(
  "a capture through a kept index runs no git status inside $name and sees racy edits",
  ({ args }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-nested-" });
      const data = path.join(cwd, "data.txt");
      // 2000-01-01, in seconds.
      const past = 946_684_800;
      let trace: string | undefined;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (trace === undefined) return liveProcess.run(input);
            const traced = { ...input, env: { ...input.env, GIT_TRACE2_EVENT: trace } };
            if (!input.args.includes("add")) return liveProcess.run(traced);
            // Same size and mtime, after the claim: only Git's racy check can see this edit.
            return fs
              .writeFileString(data, "after!\n")
              .pipe(
                Effect.andThen(fs.utimes(data, past, past)),
                Effect.orDie,
                Effect.andThen(liveProcess.run(traced)),
              );
          },
        }),
      );
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["config", "core.trustctime", "false"]);
      yield* fs.writeFileString(data, "before\n");
      yield* fs.utimes(data, past, past);
      yield* git([...args, "worktrees/nested"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      // In the file's second, the kept index leaves the file's entry racy.
      const keptIndexes = path.join(cwd, ".git", "t3-checkpoint-indexes");
      const keptIndex = yield* fs.glob("*/index.*", { root: keptIndexes });
      assert.strictEqual(keptIndex.length, 1);
      yield* fs.utimes(path.join(keptIndexes, keptIndex[0]!), past, past);
      trace = path.join(cwd, ".git", "trace2.json");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const events = (yield* fs.readFileString(trace)).split("\n");
      const starts = events.filter((line) => line.includes('"event":"start"'));
      assert.isTrue(starts.some((line) => line.includes('"add"')));
      assert.isFalse(starts.some((line) => line.includes('"read-tree"')));
      assert.deepEqual(
        events.filter(
          (line) => line.includes('"event":"child_start"') && line.includes('"status"'),
        ),
        [],
      );
      assert.strictEqual((yield* git(["show", `${checkpointRef}:data.txt`])).stdout, "after!\n");
      const nestedHead = (yield* git([
        "-C",
        "worktrees/nested",
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      assert.strictEqual(
        (yield* git(["ls-tree", "-r", checkpointRef, "--", "worktrees"])).stdout,
        `160000 commit ${nestedHead}\tworktrees/nested\n`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["sha1", "sha256"] as const)(
  "checkpoint object isolation supports linked worktrees with $0 objects",
  (format) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-worktree-" });
      // A separator must remain part of the alternate's path, not split the list.
      const platform = yield* HostProcess.Platform;
      const cwd = path.join(sandbox, platform === "win32" ? "repo;space" : 'repo:space"\u0001');
      yield* fs.makeDirectory(cwd);
      yield* driver.execute({
        operation: "test.init",
        cwd,
        args: ["init", `--object-format=${format}`],
      });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const worktree = path.join(sandbox, "linked");
      yield* git(["worktree", "add", "-b", "linked", worktree]);
      yield* fs.writeFileString(path.join(worktree, "untracked.txt"), "linked worktree\n");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      yield* driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef });
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout,
        "linked worktree\n",
      );
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a linked worktree reuses its index scan across clean-head probes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clean-head-worktree-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    // Keep the checkout byte-for-byte, so the worktree's index is clean on every host.
    yield* git(["config", "core.autocrlf", "false"]);
    // The worktree checks out HEAD, so its index is clean while the main checkout is not.
    const worktree = path.join(sandbox, "linked");
    yield* git(["worktree", "add", "-b", "linked", worktree]);
    // Drop the cache-tree extension now, so flagging later rewrites the index at the same size.
    yield* git(["-C", worktree, "update-index", "--assume-unchanged", "file.txt"]);
    yield* git(["-C", worktree, "update-index", "--no-assume-unchanged", "file.txt"]);

    // One commit ahead of its upstream, so a status that counts commits would say so.
    yield* git(["branch", "base"]);
    yield* git(["-C", worktree, "branch", "--set-upstream-to=base"]);
    yield* git(["-C", worktree, "commit", "--allow-empty", "-m", "ahead"]);

    let scans = 0;
    let statusOutput = "";
    const liveProcess = yield* VcsProcess.VcsProcess;
    const countingDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("ls-files") && input.args.includes("-v")) scans += 1;
          return liveProcess.run(input).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (input.args.includes("status")) statusOutput += result.stdout;
              }),
            ),
          );
        },
      }),
    );
    assert.notStrictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
    assert.notStrictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
    assert.strictEqual(scans, 0);
    assert.include(statusOutput, "# branch.upstream base");
    assert.notMatch(statusOutput, /^# branch\.ab \+1 /m);

    // Give the flagged index the cached index's timestamps, as a coarse clock would.
    const index = path.join(cwd, ".git", "worktrees", "linked", "index");
    const before = yield* fs.stat(index);
    yield* git(["-C", worktree, "update-index", "--assume-unchanged", "file.txt"]);
    yield* fs.utimes(index, Option.getOrThrow(before.atime), Option.getOrThrow(before.mtime));
    assert.strictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips untracked nested repositories without a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-unborn-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const nested = "scratch/empty [repo]";
    yield* git(["init", nested]);
    yield* git(["init", "another empty"]);
    yield* fileSystem.writeFileString(path.join(cwd, nested, "private.txt"), "nested\n");
    yield* git(["init", "committed"]);
    yield* git([
      "-C",
      "committed",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    const nestedHead = (yield* git(["-C", "committed", "rev-parse", "HEAD"])).stdout.trim();
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", checkpointRef, "--", nested])).stdout, "");
    assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "another empty"])).stdout, "");
    assert.strictEqual(
      (yield* git(["ls-tree", checkpointRef, "--", "committed"])).stdout,
      `160000 commit ${nestedHead}\tcommitted\n`,
    );
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, nested, "private.txt")),
      "nested\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Root reads mode-000 files, so the permission failure only exists for other users.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "checkpoint capture keeps the indexed version of files it cannot read",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-checkpoint-unreadable-",
      });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fileSystem.writeFileString(path.join(cwd, "locked.txt"), "committed\n");
      yield* git(["add", "locked.txt"]);
      yield* git(["commit", "-m", "locked"]);
      yield* fileSystem.writeFileString(path.join(cwd, "locked.txt"), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "secret.txt"), "untracked\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
      yield* Effect.acquireRelease(
        Effect.all([
          fileSystem.chmod(path.join(cwd, "locked.txt"), 0),
          fileSystem.chmod(path.join(cwd, "secret.txt"), 0),
        ]),
        () =>
          Effect.all([
            fileSystem.chmod(path.join(cwd, "locked.txt"), 0o644),
            fileSystem.chmod(path.join(cwd, "secret.txt"), 0o644),
          ]).pipe(Effect.orDie),
      );

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:locked.txt`])).stdout,
        "committed\n",
      );
      assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "secret.txt"])).stdout, "");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture leaves out device files once staging has failed on them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-nul-" });
    const stagings: Array<string> = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (!input.args.includes("add") || !input.env?.GIT_OBJECT_DIRECTORY) {
            return liveProcess.run(input);
          }
          // Git for Windows stops at the first file it cannot open, so the command fails as a whole.
          const failing = [
            { file: "NUL", exclusion: ":(exclude,icase,glob)**/nul" },
            { file: "it's/Aux.c", exclusion: ":(exclude,icase,glob)**/aux.*" },
          ].find(({ exclusion }) => !input.args.includes(exclusion));
          stagings.push(failing?.file ?? "staged");
          if (failing === undefined) return liveProcess.run(input);
          return liveProcess.run({
            ...input,
            command: process.execPath,
            args: [
              "-e",
              "process.stderr.write(process.argv[1]); process.exit(128)",
              `error: open("${failing.file}"): No such file or directory\n`,
            ],
          });
        },
      }),
    );
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    for (const contents of ["first\n", "second\n"]) {
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), contents);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, contents);
    }
    assert.deepStrictEqual(stagings, ["NUL", "it's/Aux.c", "staged", "staged"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// `> NUL` in a POSIX shell on Windows creates a real file that Git cannot open.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "checkpoints capture and restore when a folder holds files named after devices",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-nul-" });
      let stagings = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("add") && input.env?.GIT_OBJECT_DIRECTORY) stagings++;
            return liveProcess.run(input);
          },
        }),
      );
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fileSystem.makeDirectory(path.join(cwd, "nested"));
      yield* fileSystem.writeFileString(path.join(cwd, "nested", "null.txt"), "new\n");
      // Only the extended path reaches a file with a device's name.
      const writeStray = (file: string) =>
        Effect.acquireRelease(fileSystem.writeFileString(`\\\\?\\${file}`, "stray output\n"), () =>
          fileSystem.remove(`\\\\?\\${file}`).pipe(Effect.orDie),
        );
      yield* writeStray(path.join(cwd, "NUL"));
      yield* writeStray(path.join(cwd, "nested", "nul"));
      yield* writeStray(path.join(cwd, "aux.c"));
      yield* writeStray(path.join(cwd, "nested", "COM1.log"));

      // The first capture learns that the folder holds the file; later ones stage once, also when
      // the user ignores it.
      for (const contents of ["first\n", "second\n", "ignored\n"]) {
        if (contents === "ignored\n")
          yield* fileSystem.writeFileString(path.join(cwd, ".git", "info", "exclude"), "/NUL\n");
        stagings = 0;
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), contents);
        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
        if (contents !== "first\n") assert.strictEqual(stagings, 1);
        assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, contents);
      }
      assert.strictEqual(
        (yield* git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout,
        "file.txt\nnested/null.txt\n",
      );

      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "later\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "later"));
      yield* fileSystem.writeFileString(path.join(cwd, "later", "new.txt"), "later\n");
      yield* writeStray(path.join(cwd, "later", "NUL"));
      yield* writeStray(path.join(cwd, "later", "prn.txt"));
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "file.txt")), "ignored\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "later", "new.txt")));
      assert.deepStrictEqual(yield* fileSystem.readDirectory(path.join(cwd, "later")), [
        "NUL",
        "prn.txt",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(!symlinksSupported)(
  "checkpoint capture writes its index into the real git dir when cwd is a symlinked subdirectory",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveRunner = yield* ProcessRunner.ProcessRunner;
      const indexFiles: string[] = [];
      const captureProcess = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            const indexFile = input.env?.GIT_INDEX_FILE;
            if (indexFile !== undefined) indexFiles.push(indexFile);
            return liveRunner.run(input);
          },
        }),
      );
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, captureProcess),
      );
      const sandbox = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-checkpoint-symlink-",
      });
      const repo = path.join(sandbox, "repo");
      const subdir = path.join(repo, "sub", "dir");
      const link = path.join(sandbox, "nest", "link");
      yield* fileSystem.makeDirectory(subdir, { recursive: true });
      yield* fileSystem.makeDirectory(path.dirname(link), { recursive: true });
      yield* fileSystem.symlink(subdir, link);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, repo);
      // Git returns ../../.git from the target; resolving it against the link reaches the decoy.
      yield* git(["-C", sandbox, "init"]);
      yield* fileSystem.writeFileString(path.join(subdir, "nested.txt"), "from-link\n");
      const realCommonDir = yield* fileSystem.realPath(path.join(repo, ".git"));

      yield* driver.checkpoints.captureCheckpoint({ cwd: link, checkpointRef });

      assert.isTrue(indexFiles.length > 0);
      for (const indexFile of indexFiles) {
        assert.strictEqual(yield* fileSystem.realPath(path.dirname(indexFile)), realCommonDir);
      }
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:sub/dir/nested.txt`])).stdout,
        "from-link\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitCaptureContract)),
);

it.effect("checkpoint capture keeps the shared index a split index still uses", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-split-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.splitIndex", "true"]);
    yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
    yield* git(["update-index", "--split-index"]);
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-files", "--cached"])).stdout, "file.txt\n");
    assert.strictEqual((yield* git(["diff", "--cached", "--name-only"])).stdout, "file.txt\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint recovery discovers nested HEAD independently of inherited GIT_DIR", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-git-dir-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty"]);
    const originalIndex = yield* fs.readFile(path.join(cwd, ".git", "index"));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        GIT_DIR: path.join(cwd, ".git"),
      }),
    );
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", checkpointRef, "--", "empty"])).stdout, "");
    assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), originalIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture still fails when a clean filter rejects a file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-checkpoint-filter-failure-",
    });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitattributes"), "file.txt filter=reject\n");
    yield* git(["config", "filter.reject.clean", "false"]);
    yield* git(["config", "filter.reject.required", "true"]);
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    const result = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );

    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(result.failure._tag, "VcsProcessExitError");
    }
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture keeps LF files that core.safecrlf would refuse to commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-safecrlf-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitattributes"), "*.txt text eol=crlf\n");
    yield* git(["config", "core.safecrlf", "true"]);
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture refuses a truncated nested repository listing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-truncated-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty"]);
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          liveProcess
            .run(input)
            .pipe(
              Effect.map((result) =>
                input.args.includes("--others") ? { ...result, stdoutTruncated: true } : result,
              ),
            ),
      }),
    );

    const result = yield* Effect.result(
      captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );

    assert.strictEqual(result._tag, "Failure");
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips an ignored project while keeping its allowed sibling", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-ignored-" });
    const { git } = yield* makeCheckpointFixture(driver, parent);
    yield* fs.writeFileString(
      path.join(parent, ".gitignore"),
      "*\n!.gitignore\n!file.txt\n!keep/\n!keep/**\n",
    );
    const ignoredCwd = path.join(parent, "ignored");
    const keepCwd = path.join(parent, "keep");
    yield* fs.makeDirectory(ignoredCwd);
    yield* fs.makeDirectory(keepCwd);
    yield* fs.writeFileString(path.join(ignoredCwd, "secret.txt"), "private\n");
    yield* fs.writeFileString(path.join(keepCwd, "new.txt"), "new\n");
    const originalIndex = yield* fs.readFile(path.join(parent, ".git", "index"));
    const ignoredRef = CheckpointRef.make("refs/t3/checkpoints/ignored");
    const keepRef = CheckpointRef.make("refs/t3/checkpoints/keep");

    const ignored = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd: ignoredCwd, checkpointRef: ignoredRef }),
    );
    yield* driver.checkpoints.captureCheckpoint({ cwd: keepCwd, checkpointRef: keepRef });

    assert.strictEqual((yield* git(["show", `${keepRef}:keep/new.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", keepRef, "--", "ignored"])).stdout, "");
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: parent, checkpointRef: ignoredRef }),
    );
    assert.deepEqual(yield* fs.readFile(path.join(parent, ".git", "index")), originalIndex);
    assert.strictEqual(ignored._tag, "Failure");
    if (ignored._tag === "Failure") {
      assert.strictEqual(ignored.failure._tag, "VcsUnsupportedOperationError");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { workspace: "the repository root", subdirectory: "" },
  { workspace: "a subdirectory", subdirectory: "sub" },
])(
  "checkpoint capture keeps new files in $workspace when the root .gitignore has a blank CRLF line",
  ({ subdirectory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-crlf-ignore-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, parent);
      yield* fs.writeFileString(path.join(parent, ".gitignore"), "a.txt\r\n\r\nb.txt\r\n");
      const cwd = path.join(parent, subdirectory);
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "notes.md"), "notes\n");
      const notesPath = subdirectory === "" ? "notes.md" : `${subdirectory}/notes.md`;

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.include(
        (yield* git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout.split("\n"),
        notesPath,
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { tracking: "committed-only", committed: ["committed.txt"], staged: [] },
  { tracking: "staged-only", committed: [], staged: ["staged.txt"] },
  { tracking: "mixed", committed: ["committed.txt"], staged: ["staged.txt"] },
  { tracking: "unreadable-index", committed: ["committed.txt"], staged: [], corrupt: true },
])(
  "checkpoint capture keeps $tracking tracked edits but excludes new files in a project ignored later",
  ({ committed, staged, corrupt }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-ignored-later-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, parent);
      const cwd = path.join(parent, "sub");
      yield* fs.makeDirectory(cwd);
      for (const file of committed) {
        yield* fs.writeFileString(path.join(cwd, file), "committed\n");
        yield* git(["add", `sub/${file}`]);
      }
      if (committed.length > 0) {
        yield* git(["commit", "-m", "track project"]);
      }
      for (const file of staged) {
        yield* fs.writeFileString(path.join(cwd, file), "staged\n");
        yield* git(["add", `sub/${file}`]);
      }
      const tracked = [...committed, ...staged];
      yield* fs.writeFileString(path.join(parent, ".gitignore"), "sub/\n");
      for (const file of tracked) {
        yield* fs.writeFileString(path.join(cwd, file), `${file} working\n`);
      }
      yield* fs.writeFileString(path.join(cwd, "secret.txt"), "private\n");
      if (corrupt === true) {
        // An index header with a version no Git writes.
        const bytes = yield* fs.readFile(path.join(parent, ".git", "index"));
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(4, 99);
        yield* fs.writeFile(path.join(parent, ".git", "index"), bytes);
      }
      const originalIndex = yield* fs.readFile(path.join(parent, ".git", "index"));

      const captured = yield* Effect.result(
        driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
      );

      assert.deepEqual(yield* fs.readFile(path.join(parent, ".git", "index")), originalIndex);
      if (captured._tag === "Failure") return yield* captured.failure;
      assert.strictEqual(
        (yield* git(["ls-tree", "-r", "--name-only", checkpointRef, "--", "sub"])).stdout,
        tracked.map((file) => `sub/${file}\n`).join(""),
      );
      for (const file of tracked) {
        assert.strictEqual(
          (yield* git(["show", `${checkpointRef}:sub/${file}`])).stdout,
          `${file} working\n`,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { phase: "add", nestedRecovery: false, expireRecovery: false },
  { phase: "update-ref", nestedRecovery: false, expireRecovery: false },
  { phase: "update-ref", nestedRecovery: true, expireRecovery: false },
  { phase: "add", nestedRecovery: true, expireRecovery: false },
  { phase: "add", nestedRecovery: true, expireRecovery: true },
])(
  "checkpoint handles a $phase lock with nestedRecovery=$nestedRecovery, expireRecovery=$expireRecovery",
  ({ phase, nestedRecovery, expireRecovery }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveRunner = yield* ProcessRunner.ProcessRunner;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-ref-race-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      if (nestedRecovery) yield* git(["init", "empty"]);
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git", "index"));
      const refLockPath = path.join(cwd, ".git", `${checkpointRef}.lock`);
      const failed = yield* Deferred.make<void>();
      const retryReached = yield* Deferred.make<void>();
      const allowRetry = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      const privateIndexes = new Set<string>();
      let racedAttempts = 0;
      let discoveries = 0;
      let stageError: VcsProcessExitError | undefined;
      const captureProcess = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            if (input.args.includes("--others") && !input.args.includes("--ignored"))
              discoveries += 1;
            if (input.env?.GIT_INDEX_FILE) privateIndexes.add(input.env.GIT_INDEX_FILE);
            const initialStage =
              phase === "add" &&
              nestedRecovery &&
              !input.args.some((arg) => arg.startsWith(":(exclude,literal)"));
            if (!input.args.includes(phase) || initialStage || ++racedAttempts !== 1) {
              return liveRunner.run(input);
            }
            const lockPath = phase === "add" ? `${input.env!.GIT_INDEX_FILE!}.lock` : refLockPath;
            return Effect.gen(function* () {
              yield* fs
                .makeDirectory(path.dirname(lockPath), { recursive: true })
                .pipe(Effect.orDie);
              yield* fs.writeFileString(lockPath, "concurrent ref writer").pipe(Effect.orDie);
              return yield* liveRunner.run(input).pipe(
                Effect.ensuring(fs.remove(lockPath).pipe(Effect.orDie)),
                Effect.tap(() => Deferred.succeed(failed, undefined)),
              );
            });
          },
        }),
      );
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            captureProcess.run(input).pipe(
              Effect.tapError((error) => {
                if (input.args.includes("add") && error._tag === "VcsProcessExitError")
                  stageError = error;
                return Effect.void;
              }),
            ),
        }),
      );
      const captureStore = yield* makeCaptureStore(captureDriver, cwd);
      const fiber = yield* captureStore.captureCheckpoint({ cwd, checkpointRef }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: (duration) =>
            Duration.toMillis(duration) === 75
              ? Deferred.succeed(retryReached, undefined).pipe(
                  Effect.andThen(Deferred.await(allowRetry)),
                )
              : clock.sleep(duration),
        }),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* Deferred.await(failed);
      yield* Deferred.await(retryReached);
      if (expireRecovery) yield* TestClock.adjust("5 seconds");
      else yield* Deferred.succeed(allowRetry, undefined);
      const result = yield* Fiber.join(fiber);
      if (expireRecovery) {
        if (Exit.isSuccess(result))
          return yield* Effect.die("Expected the recovery deadline to expire");
        const error = Cause.findErrorOption(result.cause);
        assert.isTrue(error._tag === "Some");
        if (error._tag === "Some") assert.strictEqual(error.value, stageError);
      } else assert.isTrue(Exit.isSuccess(result));
      assert.strictEqual(racedAttempts, expireRecovery ? 1 : 2);
      assert.strictEqual(discoveries, nestedRecovery ? 1 : 0);
      assert.strictEqual(privateIndexes.size, 1);
      assert.strictEqual(
        yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }),
        !expireRecovery,
      );
      for (const index of privateIndexes) {
        assert.isFalse(yield* fs.exists(index));
        assert.isFalse(yield* fs.exists(`${index}.lock`));
      }
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitCaptureContract)),
);

it.effect("checkpoint recovery preserves interruption and removes the private index", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-recovery-interrupt-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["init", "empty"]);
    const entered = yield* Deferred.make<void>();
    let privateIndex: string | undefined;
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("add") && input.args.includes("-A"))
            privateIndex = input.env?.GIT_INDEX_FILE;
          return input.args.includes("--others") && !input.args.includes("--ignored")
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : liveProcess.run(input);
        },
      }),
    );
    const fiber = yield* captureDriver.checkpoints
      .captureCheckpoint({ cwd, checkpointRef })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isDefined(privateIndex);
    assert.isFalse(yield* fs.exists(privateIndex!));
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["sparse", "flags", "manual-skip", "missing", "non-cone-missing"] as const).map(
      (indexState) => ({ nested, indexState }),
    ),
  ),
)(
  "sparse checkpoint preserves two captures (nested=$nested, index=$indexState)",
  ({ nested, indexState }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      let freshReadTrees = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("read-tree") && input.args.includes("index.sparse=true"))
              freshReadTrees++;
            return liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-sparse-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const write = Effect.fn(function* (name: string, contents: string) {
        yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, name), contents);
      });
      for (const name of [
        "scope/in/edit",
        "scope/in/delete",
        "scope/out/deep/absent",
        "scope/out/present",
        "elsewhere/file",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "sparse fixture"]);
      yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "scope/in", "elsewhere"]);
      if (indexState === "non-cone-missing")
        yield* git(["sparse-checkout", "set", "--no-cone", "/scope/in/", "/elsewhere/"]);
      yield* write("scope/in/edit", "staged\n");
      yield* write("elsewhere/file", "staged outside\n");
      yield* git(["add", "."]);
      if (indexState === "flags")
        yield* git(["update-index", "--assume-unchanged", "scope/in/delete"]);
      if (indexState === "manual-skip")
        yield* git(["update-index", "--skip-worktree", "scope/in/delete"]);
      yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
      yield* write("scope/in/edit", "working\n");
      yield* write("scope/out/present", "modified skipped\n");
      yield* write("scope/out/new file", "new outside cone\n");
      yield* write("elsewhere/file", "working outside\n");
      yield* fs.remove(path.join(cwd, "scope/in/delete"));
      const indexPath = path.join(cwd, ".git/index");
      if (indexState.endsWith("missing")) yield* fs.remove(indexPath);
      const originalIndex = yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      for (const turn of [1, 2]) {
        const ref = CheckpointRef.make(`refs/t3/checkpoints/sparse/${turn}`);
        if (turn === 2) {
          yield* write("scope/in/edit", "second\n");
          yield* fs.remove(path.join(cwd, "scope/out/new file"));
          yield* write("scope/out/second", "second addition\n");
        }
        const capture = driver.checkpoints.captureCheckpoint({
          cwd: captureCwd,
          checkpointRef: ref,
        });
        if (indexState === "non-cone-missing") {
          assert.strictEqual((yield* capture.pipe(Effect.flip))._tag, "VcsProcessExitError");
          assert.isFalse(
            yield* driver.checkpoints.hasCheckpointRef({ cwd: captureCwd, checkpointRef: ref }),
          );
          assert.isFalse(yield* fs.exists(indexPath));
          break;
        }
        yield* capture;
        for (const [name, content] of [
          ["scope/out/deep/absent", "original\n"],
          ["scope/out/present", "modified skipped\n"],
          ["scope/in/edit", turn === 1 ? "working\n" : "second\n"],
          ["elsewhere/file", nested ? "original\n" : "working outside\n"],
          [
            turn === 1 ? "scope/out/new file" : "scope/out/second",
            turn === 1 ? "new outside cone\n" : "second addition\n",
          ],
        ]) {
          assert.strictEqual((yield* git(["show", `${ref}:${name}`])).stdout, content);
        }
        const files = (yield* git(["ls-tree", "-rz", "--name-only", ref])).stdout.split("\0");
        assert.notInclude(files, "scope/in/delete");
        if (turn === 2) assert.notInclude(files, "scope/out/new file");
        assert.deepEqual(
          yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null)),
          originalIndex,
        );
        assert.isFalse(yield* fs.exists(path.join(cwd, "scope/out/deep/absent")));
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "elsewhere/file")),
          "working outside\n",
        );
      }
      assert.strictEqual(freshReadTrees, indexState === "missing" ? 2 : 0);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  (["normal", "skip-worktree", "assume-unchanged", "sparse"] as const).flatMap((indexMode) =>
    [1, 3, 4096].map((chunkSize) => ({ indexMode, chunkSize })),
  ),
)(
  "checkpoint index inspection handles entries beyond the output cap (index=$indexMode, chunk=$chunkSize)",
  ({ indexMode, chunkSize }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-inspection-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "stable filter=probe\n");
      yield* fs.writeFileString(path.join(cwd, "stable"), "unchanged\n");
      yield* fs.writeFileString(path.join(cwd, "z-skipped"), "original\n");
      yield* fs.writeFileString(path.join(cwd, "z-deleted"), "original\n");
      yield* fs.makeDirectory(path.join(cwd, "excluded"));
      yield* fs.writeFileString(path.join(cwd, "excluded/file"), "absent\n");
      yield* fs.writeFileString(
        path.join(cwd, ".git/filter.cjs"),
        'require("node:fs").appendFileSync(".git/reads", "read\\n"); process.stdin.pipe(process.stdout);',
      );
      yield* git(["config", "filter.probe.clean", "node .git/filter.cjs"]);
      yield* git(["config", "core.trustctime", "false"]);
      yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
      yield* fs.utimes(path.join(cwd, "z-skipped"), 1_700_000_000, 1_700_000_000);
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "inspection fixture"]);
      const flagged = indexMode === "skip-worktree" || indexMode === "assume-unchanged";
      if (flagged) {
        yield* git(["update-index", `--${indexMode}`, "z-skipped", "z-deleted"]);
        yield* git(["config", "core.ignorestat", "true"]);
        yield* fs.remove(path.join(cwd, "z-deleted"));
      }
      if (indexMode === "sparse")
        yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "included"]);
      yield* fs.writeFileString(path.join(cwd, "z-skipped"), "modified\n");
      // A flagged edit with the indexed size and mtime is invisible to Git's stat check.
      if (flagged) yield* fs.utimes(path.join(cwd, "z-skipped"), 1_700_000_000, 1_700_000_000);
      yield* fs.writeFileString(path.join(cwd, ".git/reads"), "");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      let freshReadTrees = 0;
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("read-tree") && !input.args.includes("--reset"))
              freshReadTrees++;
            return liveProcess.run(
              input.args.includes("ls-files")
                ? {
                    ...input,
                    maxOutputBytes: 8,
                    onStdoutChunk: (chunk) => {
                      for (let i = 0; i < chunk.length; i += chunkSize)
                        input.onStdoutChunk?.(chunk.subarray(i, i + chunkSize));
                    },
                  }
                : input,
            );
          },
        }),
      );
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual((yield* git(["show", `${checkpointRef}:z-skipped`])).stdout, "modified\n");
      const files = (yield* git(["ls-tree", "-z", "--name-only", checkpointRef])).stdout.split(
        "\0",
      );
      if (flagged) assert.notInclude(files, "z-deleted");
      else assert.include(files, "z-deleted");
      assert.strictEqual(freshReadTrees, 0);
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/reads")), "");
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([1_700_000_000, 1_700_000_000.9999])(
  "checkpoint capture preserves same-size edits with racy index timestamps (%s)",
  (timestamp) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-racy-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const filePath = path.join(cwd, "file.txt");
      const indexPath = path.join(cwd, ".git", "index");
      yield* git(["config", "core.trustctime", "false"]);
      yield* fileSystem.writeFileString(filePath, "before\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);
      yield* git(["add", "file.txt"]);
      yield* git(["commit", "-m", "record racy file"]);
      yield* fileSystem.utimes(indexPath, timestamp, timestamp);
      const originalIndex = yield* fileSystem.readFile(indexPath);
      const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
      yield* driver.checkpoints.prepareCheckpoint!(cwd);
      yield* fileSystem.writeFileString(path.join(cwd, "new.txt"), "during draft\n");
      yield* fileSystem.writeFileString(filePath, "after!\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "after!\n");
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:new.txt`])).stdout,
        "during draft\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
      assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["local", "mixed", "exit", "non-UTF-8 refs", "pruned ref"] as const)(
  "checkpoint authorship uses local evidence or full fallback ($0)",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-authorship-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["commit", "-am", "baseline"]);
      const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/authorship/from");
      const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/authorship/to");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
      if (mode !== "local" && mode !== "exit") {
        yield* fs.writeFileString(path.join(cwd, "imported.txt"), "upstream\n");
        yield* git(["add", "."]);
        const tree = (yield* git(["write-tree"])).stdout.trim();
        const imported = (yield* git([
          "commit-tree",
          tree,
          "-p",
          "HEAD",
          "-m",
          "upstream",
        ])).stdout.trim();
        yield* git([
          "update-ref",
          "--create-reflog",
          "-m",
          "fetch origin: fast-forward",
          "refs/remotes/origin/main",
          imported,
        ]);
        yield* git(["reset", "--hard", imported]);
      }
      yield* fs.writeFileString(path.join(cwd, "local.txt"), "local\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "local"]);
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: toCheckpointRef,
        previousCheckpointRef: fromCheckpointRef,
      });

      const reflogScopes: string[] = [];
      const queryDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (mode === "non-UTF-8 refs" && input.args.includes("for-each-ref")) {
              return liveProcess
                .run(input)
                .pipe(Effect.map((result) => ({ ...result, stdoutInvalidUtf8: true })));
            }
            // Pruned between listing the refs and walking their reflogs.
            if (mode === "pruned ref" && input.args.includes("for-each-ref")) {
              return liveProcess.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: `refs/remotes/origin/pruned\n${result.stdout}`,
                })),
              );
            }
            if (!input.args.includes("--walk-reflogs")) return liveProcess.run(input);
            const scope = input.args.includes("--all")
              ? `worktree HEADs${input.args.includes("--branches") ? " and --branches" : ""}`
              : input.args.includes("--remotes")
                ? "--remotes"
                : input.args.includes("--stdin")
                  ? "refs"
                  : "HEAD";
            reflogScopes.push(scope);
            if (scope !== "HEAD" || mode !== "exit") return liveProcess.run(input);
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 1,
                detail: "HEAD reflog unavailable.",
              }),
            );
          },
        }),
      );
      assert.deepEqual(
        yield* queryDriver.checkpoints.listAuthoredPaths({
          cwd,
          fromCheckpointRef,
          toCheckpointRef,
        }),
        new Set(["local.txt"]),
      );
      assert.deepEqual(
        reflogScopes,
        {
          local: ["HEAD"],
          mixed: ["HEAD", "refs", "worktree HEADs"],
          // Without an import no remote-tracking ref holds the turn's commits, so none is read.
          exit: ["HEAD"],
          "non-UTF-8 refs": ["HEAD", "--remotes", "worktree HEADs and --branches"],
          "pruned ref": ["HEAD", "refs", "worktree HEADs"],
        }[mode],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint authorship reads only reflogs of refs holding the turn's commits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const liveProcess = yield* VcsProcess.VcsProcess;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-imports-" });
    const upstream = path.join(root, "upstream");
    const primary = path.join(root, "primary");
    const cwd = path.join(root, "turn");
    const git = (repo: string, args: ReadonlyArray<string>, stdin?: string) =>
      driver.execute({
        operation: "checkpoint-test",
        cwd: repo,
        args: ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
        ...(stdin === undefined ? {} : { stdin }),
      });
    const commitFile = (repo: string, file: string) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(path.join(repo, file), `${file}\n`);
        yield* git(repo, ["add", "."]);
        yield* git(repo, ["commit", "-m", file]);
      });
    yield* fs.makeDirectory(upstream);
    yield* git(upstream, ["init"]);
    yield* commitFile(upstream, "base.txt");
    yield* git(root, ["clone", upstream, primary]);
    yield* git(primary, ["worktree", "add", cwd, "-b", "turn"]);
    const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/imports/from");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/imports/to");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });

    // Refs updated during the turn that hold none of its commits.
    const base = (yield* git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    const unrelated = Array.from({ length: 200 }, (_, index) => [
      `create refs/remotes/origin/unrelated-${index} ${base}`,
      `create refs/heads/unrelated-${index} ${base}`,
      `create refs/t3/checkpoints/unrelated-${index} ${base}`,
    ]).flat();
    yield* git(
      cwd,
      ["update-ref", "--create-reflog", "-m", "fetch origin: storing head", "--stdin"],
      `${unrelated.join("\n")}\n`,
    );

    // Fetched and fast-forwarded: imported.
    yield* git(upstream, ["checkout", "-b", "release"]);
    yield* commitFile(upstream, "fetched.txt");
    // Made in another worktree that then moved on, pushed, and fetched back: local.
    yield* git(primary, ["checkout", "--detach"]);
    yield* commitFile(primary, "own.txt");
    yield* git(primary, ["push", "origin", "HEAD:refs/heads/pushed"]);
    yield* git(primary, ["checkout", "-"]);
    yield* git(upstream, ["merge", "pushed", "--no-edit"]);
    yield* git(upstream, ["checkout", "-b", "feature"]);
    yield* commitFile(upstream, "picked.txt");
    yield* git(cwd, ["fetch", "origin"]);
    yield* git(cwd, ["merge", "--ff-only", "origin/release"]);
    // Cherry-picked from a fetched branch: a new local commit.
    yield* git(cwd, ["cherry-pick", "origin/feature"]);
    yield* commitFile(cwd, "local.txt");
    // Pushing imported commits elsewhere must not make them look local.
    yield* git(cwd, ["push", "origin", "HEAD:refs/heads/mirror"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: toCheckpointRef,
      previousCheckpointRef: fromCheckpointRef,
    });

    const reflogWalks: Array<{ args: ReadonlyArray<string>; refs: ReadonlyArray<string> }> = [];
    const queryDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("--walk-reflogs")) {
            reflogWalks.push({ args: input.args, refs: (input.stdin ?? "").split("\n") });
          }
          return liveProcess.run(input);
        },
      }),
    );
    assert.deepEqual(
      yield* queryDriver.checkpoints.listAuthoredPaths({ cwd, fromCheckpointRef, toCheckpointRef }),
      new Set(["own.txt", "picked.txt", "local.txt"]),
    );
    assert.isNotEmpty(reflogWalks);
    for (const { args, refs } of reflogWalks) {
      // Refs come only from the explicit list; --all is limited to worktree HEADs.
      const selectors = args.filter((arg) => /^--(?:all|branches|remotes|glob|tags)\b/.test(arg));
      assert.deepEqual(selectors, args.includes("--all") ? ["--all"] : []);
      if (args.includes("--all")) assert.include(args, "--exclude=refs/*");
      for (const ref of refs) assert.notInclude(ref, "unrelated");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint authorship works with git that rejects --diff-merges=remerge", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const liveProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-old-git-" });
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["commit", "-am", "baseline"]);
    const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/old-git/from");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/old-git/to");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    yield* fs.writeFileString(path.join(cwd, "local.txt"), "local\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "local"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: toCheckpointRef,
      previousCheckpointRef: fromCheckpointRef,
    });

    // Git before 2.36 (Ubuntu 22.04 ships 2.34.1) has no remerge diff mode.
    const oldGitDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.at(-1) === "version" && input.args.length <= 3) {
            return liveProcess
              .run(input)
              .pipe(Effect.map((result) => ({ ...result, stdout: "git version 2.34.1\n" })));
          }
          if (!input.args.includes("--diff-merges=remerge")) return liveProcess.run(input);
          return Effect.fail(
            new VcsProcessExitError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              exitCode: 128,
              detail: "fatal: unknown value for --diff-merges: remerge",
            }),
          );
        },
      }),
    );
    assert.deepEqual(
      yield* oldGitDriver.checkpoints.listAuthoredPaths({
        cwd,
        fromCheckpointRef,
        toCheckpointRef,
      }),
      new Set(["local.txt"]),
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a branch switch landing after the snapshot belongs to the next checkpoint", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-switch-race-" });
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "checkpoint-test", cwd, args });
    yield* git(["init"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "A\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "a"]);
    yield* git(["checkout", "-b", "b"]);
    yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "B\n");
    yield* git(["commit", "-am", "b"]);
    yield* git(["checkout", "-"]);
    const [first, second, third] = ["1", "2", "3"].map((turn) =>
      CheckpointRef.make(`refs/t3/checkpoints/switch-race/${turn}`),
    ) as [CheckpointRef, CheckpointRef, CheckpointRef];
    const racedDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
          const result = yield* liveProcess.run(input);
          if (input.args.includes("write-tree")) yield* git(["checkout", "b"]).pipe(Effect.orDie);
          return result;
        }),
      }),
    );
    const changedSince = (fromCheckpointRef: CheckpointRef, toCheckpointRef: CheckpointRef) =>
      Effect.gen(function* () {
        const refs = { cwd, fromCheckpointRef, toCheckpointRef };
        return {
          patch: yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false }),
          authored: yield* driver.checkpoints.listAuthoredPaths(refs),
        };
      });

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: first });
    yield* racedDriver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: second,
      previousCheckpointRef: first,
    });
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: third,
      previousCheckpointRef: second,
    });

    assert.deepEqual(yield* changedSince(first, second), { patch: "", authored: null });
    assert.deepEqual(yield* changedSince(second, third), { patch: "", authored: null });
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([{ snapshot: "before the switch" }, { snapshot: "after the switch" }])(
  "a turn that switched branches from a clean folder starts on the branch it landed on (snapshot $snapshot)",
  ({ snapshot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-checkpoint-clean-switch-",
      });
      const git = (args: ReadonlyArray<string>, at = 1_700_000_000) =>
        driver.execute({
          operation: "checkpoint-test",
          cwd,
          args,
          env: { ...process.env, GIT_COMMITTER_DATE: `@${at} +0000` },
        });
      yield* git(["init"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "base\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "base"]);
      yield* git(["branch", "b"]);
      yield* git(["checkout", "-b", "a"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "a\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "a"]);
      const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const [first, second] = ["1", "2"].map((turn) =>
        CheckpointRef.make(`refs/t3/checkpoints/clean-switch/${turn}`),
      ) as [CheckpointRef, CheckpointRef];
      const refs = { cwd, fromCheckpointRef: first, toCheckpointRef: second };

      if (snapshot === "before the switch") {
        yield* driver.checkpoints.captureHeadCheckpoint({ cwd, checkpointRef: first, head });
      }
      yield* git(["checkout", "b"], 1_700_002_000);
      if (snapshot === "after the switch") {
        yield* driver.checkpoints.captureHeadCheckpoint({
          cwd,
          checkpointRef: first,
          head,
          seenAt: 1_700_001_000_000,
        });
      }
      yield* fileSystem.writeFileString(path.join(cwd, "b.txt"), "b\n");
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: second,
        previousCheckpointRef: first,
      });

      const patch = yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false });
      assert.notInclude(patch, "a.txt");
      assert.include(patch, "b/b.txt");
      assert.isNull(yield* driver.checkpoints.listAuthoredPaths(refs));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a turn's diff shows a committed submodule update that Git settings hide", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-submodule-" });
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "checkpoint-test", cwd, args });
    yield* git(["init"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "diff.ignoreSubmodules", "all"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "sub"));
    yield* git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`]);
    yield* git(["commit", "-m", "add submodule"]);
    const [first, second] = ["1", "2"].map((turn) =>
      CheckpointRef.make(`refs/t3/checkpoints/submodule/${turn}`),
    ) as [CheckpointRef, CheckpointRef];
    const refs = { cwd, fromCheckpointRef: first, toCheckpointRef: second };
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: first });
    yield* git(["update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub`]);
    yield* git(["commit", "-m", "bump submodule"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: second,
      previousCheckpointRef: first,
    });

    const patch = yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false });
    assert.include(patch, `+Subproject commit ${"2".repeat(40)}`);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture preserves racy edits made after resetting the index", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-racy-reset-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const racyPath = path.join(cwd, "racy.txt");
    const indexPath = path.join(cwd, ".git", "index");
    const timestamp = 1_700_000_000;
    yield* git(["config", "core.trustctime", "false"]);
    yield* fileSystem.writeFileString(racyPath, "before\n");
    yield* fileSystem.utimes(racyPath, timestamp, timestamp);
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "record racy file"]);
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
    yield* git(["add", "file.txt"]);
    yield* fileSystem.utimes(indexPath, timestamp, timestamp);
    const originalIndex = yield* fileSystem.readFile(indexPath);
    const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
          const result = yield* liveProcess.run(input);
          if (input.args.includes("read-tree") && input.args.includes("--reset")) {
            yield* fileSystem.writeFileString(racyPath, "after!\n").pipe(Effect.orDie);
            yield* fileSystem.utimes(racyPath, timestamp, timestamp).pipe(Effect.orDie);
          }
          return result;
        }),
      }),
    );

    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:racy.txt`])).stdout, "after!\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "staged\n");
    assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
    assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["normal", "flags", "split"] as const).map((indexMode) => ({ nested, indexMode })),
  ),
)(
  "checkpoint index reuse preserves two turns (nested=$nested, index=$indexMode)",
  ({ nested, indexMode }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-turns-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const write = (name: string, contents: string) =>
        fileSystem.writeFileString(path.join(cwd, name), contents);
      yield* fileSystem.makeDirectory(path.join(cwd, "scope"));
      for (const name of [
        "scope/staged",
        "scope/deleted",
        "scope/assumed",
        "scope/skipped",
        "outside",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial scoped files"]);
      yield* write("scope/staged", "staged\n");
      yield* write("scope/new-deleted", "staged then deleted\n");
      yield* write("outside", "staged outside\n");
      yield* git(["add", "."]);
      if (indexMode === "flags") {
        yield* git(["update-index", "--assume-unchanged", "scope/assumed"]);
        yield* git(["update-index", "--skip-worktree", "scope/skipped"]);
      }
      if (indexMode === "split") {
        yield* git(["update-index", "--split-index"]);
      }
      const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped", "outside"]) {
        yield* write(name, "working\n");
      }
      yield* write("scope/new", "first\n");
      yield* fileSystem.remove(path.join(cwd, "scope/deleted"));
      yield* fileSystem.remove(path.join(cwd, "scope/new-deleted"));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      const first = CheckpointRef.make("refs/t3/checkpoints/turns/1");
      const second = CheckpointRef.make("refs/t3/checkpoints/turns/2");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: first });
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped"]) {
        assert.strictEqual((yield* git(["show", `${first}:${name}`])).stdout, "working\n");
      }
      assert.strictEqual(
        (yield* git(["show", `${first}:outside`])).stdout,
        nested ? "original\n" : "working\n",
      );
      const files = (yield* git(["ls-tree", "-r", "--name-only", first])).stdout.split("\n");
      assert.notInclude(files, "scope/deleted");
      assert.notInclude(files, "scope/new-deleted");
      assert.include(files, "scope/new");

      yield* write("scope/staged", "second\n");
      yield* fileSystem.remove(path.join(cwd, "scope/new"));
      yield* write("scope/second", "added in second turn\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: second });
      assert.strictEqual(
        (yield* git(["diff", "--name-only", first, second])).stdout,
        "scope/new\nscope/second\nscope/staged\n",
      );
      assert.strictEqual((yield* git(["show", `${second}:scope/staged`])).stdout, "second\n");
      assert.strictEqual(
        (yield* git(["show", `${second}:scope/second`])).stdout,
        "added in second turn\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["missing", "invalid", "corrupt"] as const)(
  "checkpoint capture falls back when the user index is %s",
  (indexState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-index-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const indexPath = path.join(cwd, ".git", "index");
      const corrupt = yield* fileSystem.readFile(indexPath);
      // An index header with a version no Git writes.
      new DataView(corrupt.buffer, corrupt.byteOffset, corrupt.byteLength).setUint32(4, 99);
      if (indexState === "missing") {
        yield* fileSystem.remove(indexPath);
      } else if (indexState === "invalid") {
        yield* fileSystem.writeFileString(indexPath, "invalid index");
      } else {
        yield* fileSystem.writeFile(indexPath, corrupt);
      }

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      if (indexState === "missing") {
        assert.isFalse(yield* fileSystem.exists(indexPath));
      } else if (indexState === "invalid") {
        assert.strictEqual(yield* fileSystem.readFileString(indexPath), "invalid index");
      } else {
        assert.deepEqual(yield* fileSystem.readFile(indexPath), corrupt);
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const captureRecordingGitCommands = Effect.fn("test.captureRecordingGitCommands")(function* (
  cwd: string,
  checkpointRef: CheckpointRef,
  options?: {
    readonly echoesPathFormat?: boolean;
    readonly preparation?: "prepared" | "configured hook" | "committed" | "unborn";
    readonly afterPreparation?: Effect.Effect<unknown, VcsError>;
  },
) {
  const liveProcess = yield* VcsProcess.VcsProcess;
  const commands: Array<string | undefined> = [];
  const operations = new Set<string>();
  const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) => {
        let index = 0;
        while (input.args[index] === "-C" || input.args[index] === "-c") index += 2;
        commands.push(input.args[index]);
        operations.add(input.operation);
        const result = liveProcess.run(input);
        return options?.echoesPathFormat === true && input.args.includes("--show-toplevel")
          ? result.pipe(
              Effect.map((output) => ({
                ...output,
                stdout: `--path-format=absolute\n${output.stdout}`,
              })),
            )
          : result;
      },
    }),
  );
  if (options?.preparation === "prepared" || options?.preparation === "configured hook") {
    yield* driver.checkpoints.prepareCheckpoint!(cwd);
    assert.deepStrictEqual([...operations], ["GitVcsDriver.checkpoints.prepareCheckpoint"]);
    assert.strictEqual(commands.includes("read-tree"), options.preparation === "prepared");
    yield* options.afterPreparation ?? Effect.void;
    commands.length = 0;
  }
  yield* withHome(driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }));
  return commands;
});

it.effect.each(["committed", "prepared", "configured hook", "unborn"] as const)(
  "checkpoint capture reads the repository with one rev-parse (HEAD=%s)",
  (head) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-checkpoint-processes-" })
        .pipe(Effect.flatMap(fileSystem.realPath));
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
      if (head !== "unborn") {
        yield* makeCheckpointFixture(driver, cwd);
      } else {
        yield* git(["init"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
      }

      if (head === "configured hook") {
        yield* git(["config", "hook.example.event", "post-index-change"]);
        yield* git(["config", "hook.example.command", "true"]);
      }
      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef, {
        preparation: head,
      });

      assert.deepStrictEqual(commands, [
        "rev-parse",
        ...(head !== "unborn" ? ["log"] : []),
        "config",
        "ls-files",
        ...(head === "committed" || head === "configured hook" ? ["read-tree"] : []),
        "add",
        "write-tree",
        "commit-tree",
        "update-ref",
      ]);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      const [, ...parents] = (yield* git([
        "rev-list",
        "--parents",
        "-n",
        "1",
        checkpointRef,
      ])).stdout
        .trim()
        .split(" ");
      assert.deepStrictEqual(
        parents,
        head !== "unborn" ? [(yield* git(["rev-parse", "HEAD"])).stdout.trim()] : [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([".git/global-ignore", "~/.git/global-ignore"])(
  "checkpoint capture resolves core.excludesFile %s from a nested workspace",
  (excludesFile) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const env = yield* HostProcess.Environment;
      const process = yield* VcsProcess.VcsProcess;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-ignore-path-" }),
      );
      yield* Effect.gen(function* () {
        const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
          Effect.provideService(VcsProcess.VcsProcess, {
            ...process,
            run: (input) => process.run({ ...input, env: { ...input.env, HOME: root } }),
          }),
        );
        const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
        const cwd = path.join(root, "nested");
        yield* fs.makeDirectory(cwd);
        yield* fs.writeFileString(path.join(cwd, "tracked.txt"), "before");
        yield* git(["add", "nested"]);
        yield* git(["commit", "-m", "nested workspace"]);
        yield* git(["config", "core.excludesFile", excludesFile]);
        const rules = path.join(root, ".git", "global-ignore");
        yield* fs.writeFileString(rules, "*.local\n");
        const local = path.join(cwd, "only.local");
        yield* fs.writeFileString(local, "only copy");
        yield* git(["check-ignore", "nested/only.local"]);
        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
        const body = (yield* git(["log", "-1", "--format=%B", checkpointRef])).stdout;
        assert.match(body, /T3-External-Ignore: [0-9a-f]{64}/);
        yield* fs.remove(rules);
        assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
        assert.strictEqual(yield* fs.readFileString(local), "only copy");
      }).pipe(Effect.provideService(HostProcess.Environment, { ...env, HOME: root }));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a rewind finds ignored .gitignore files with literal pathspecs inherited", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ignore-literal-" });
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          vcsProcess.run({ ...input, env: { GIT_LITERAL_PATHSPECS: "1", ...input.env } }),
      }),
    );
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const rule = path.join(cwd, ".gitignore");
    const secret = path.join(cwd, "secret.local");
    yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "/.gitignore\n");
    yield* fs.writeFileString(rule, "*.local\n");
    yield* fs.writeFileString(secret, "only copy");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fs.remove(rule);

    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(yield* fs.readFileString(secret), "only copy");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture drops a prepared index once the user's index changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-checkpoint-stale-prep-" })
      .pipe(Effect.flatMap(fs.realPath));
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, "late.txt"), "staged late\n");
    const commands = yield* captureRecordingGitCommands(cwd, checkpointRef, {
      preparation: "prepared",
      afterPreparation: git(["add", "late.txt"]),
    });
    assert.include(commands, "read-tree");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:late.txt`])).stdout, "staged late\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint preparation runs Git again only when the last one is out of date", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const plainDriver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-checkpoint-reprepare-" })
      .pipe(Effect.flatMap(fs.realPath));
    const { git } = yield* makeCheckpointFixture(plainDriver, cwd);
    let runs = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          runs++;
          return liveProcess.run(input);
        },
      }),
    );
    const prepares = Effect.gen(function* () {
      runs = 0;
      yield* driver.checkpoints.prepareCheckpoint!(cwd);
      return runs > 0;
    });
    assert.isTrue(yield* prepares);
    assert.isFalse(yield* prepares);
    const moved = (yield* git([
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      "HEAD",
      "-m",
      "moved",
    ])).stdout.trim();
    for (const change of [
      ["update-ref", "HEAD", moved],
      ["add", "."],
      ["config", "core.autocrlf", "true"],
    ]) {
      yield* git(change);
      assert.isTrue(yield* prepares, change[0]);
      assert.isFalse(yield* prepares, change[0]);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Git before 2.31 echoes --path-format, which takes the same fallback as a newline in the path.
it.effect.each([
  { checkout: "repository", index: "clean", listings: 0 },
  { checkout: "repository", index: "invalid", listings: 0 },
  { checkout: "repository", index: "corrupt", listings: 2 },
  { checkout: "repository", index: "force-added", listings: 1 },
  { checkout: "linked worktree", index: "force-added", listings: 1 },
] as const)(
  "checkpoint capture without parsed paths reads a $index index in a $checkout",
  ({ checkout, index, listings }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-old-git-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
      let cwd = root;
      if (checkout === "linked worktree") {
        cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-old-git-" });
        yield* git(["worktree", "add", "-b", "task", cwd]);
      }
      if (index === "force-added") {
        yield* fileSystem.writeFileString(
          path.join(root, ".git", "info", "exclude"),
          "fixture.json\n",
        );
        yield* fileSystem.writeFileString(path.join(cwd, "fixture.json"), "[]\n");
        yield* git(["-C", cwd, "add", "-f", "fixture.json"]);
      }
      if (index === "invalid") {
        yield* fileSystem.writeFileString(path.join(root, ".git", "index"), "invalid index");
      }
      if (index === "corrupt") {
        // An index header with a version no Git writes.
        const indexPath = path.join(root, ".git", "index");
        const bytes = yield* fileSystem.readFile(indexPath);
        new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(4, 99);
        yield* fileSystem.writeFile(indexPath, bytes);
      }

      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef, {
        echoesPathFormat: true,
      });

      // The fingerprint lists ignored .gitignore files even when the capture need not scan the index.
      assert.strictEqual(commands.filter((command) => command === "ls-files").length, listings + 1);
      const captured = (yield* git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout;
      assert.strictEqual(captured.split("\n").includes("fixture.json"), index === "force-added");
      assert.include(captured.split("\n"), "file.txt");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture outside a repository fails with the common dir lookup error", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-no-repo-" });

    const error = yield* captureRecordingGitCommands(
      cwd,
      CheckpointRef.make("refs/t3/checkpoints/test"),
    ).pipe(Effect.flip);

    assert.instanceOf(error, VcsProcessExitError);
    assert.strictEqual(error.operation, "GitVcsDriver.checkpoints.resolveGitCommonDir");
    assert.strictEqual(error.exitCode, 128);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint capture handles a repository path containing a newline",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-new\nline-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef);

      assert.deepStrictEqual(commands, [
        "rev-parse",
        "rev-parse",
        "rev-parse",
        "config",
        "ls-files",
        "rev-parse",
        "read-tree",
        "add",
        "write-tree",
        "commit-tree",
        "update-ref",
        // Without a parsed top level, capture cannot rule out submodules.
        "submodule",
      ]);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
      assert.deepStrictEqual(
        (yield* fileSystem.readDirectory(path.join(cwd, ".git"))).filter((name) =>
          name.startsWith("t3-checkpoint-index-"),
        ),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint capture keeps whitespace at the end of Git paths",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-edge-space-capture-",
      });
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "test",
          cwd,
          args: ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
        });
      const library = path.join(parent, "library");
      yield* fileSystem.makeDirectory(library);
      yield* git(library, ["init"]);
      yield* git(library, ["commit", "--allow-empty", "-m", "initial"]);
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/edge-space");
      // The newline name takes the per-path fallback; the other takes the one-spawn answer.
      for (const name of ["repo ", "multi\nline "]) {
        const cwd = path.join(parent, name);
        yield* fileSystem.makeDirectory(cwd);
        yield* git(cwd, ["init", `--separate-git-dir=${path.join(parent, `${name.trim()} git `)}`]);
        yield* git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        yield* fileSystem.writeFileString(path.join(cwd, "dirty.txt"), "pending\n");
        yield* fileSystem.writeFileString(path.join(cwd, "lib", "dirty.txt"), "nested\n");

        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

        assert.strictEqual(
          (yield* git(cwd, ["show", `${checkpointRef}:dirty.txt`])).stdout,
          "pending\n",
        );
        assert.strictEqual(
          (yield* git(path.join(cwd, "lib"), ["show", `${checkpointRef}:dirty.txt`])).stdout,
          "nested\n",
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { operation: "restore", linkAge: "new", platformRules: "Windows" },
  { operation: "clean", linkAge: "new", platformRules: "Windows" },
  { operation: "restore", linkAge: "existing", platformRules: "Windows" },
  { operation: "clean", linkAge: "new", platformRules: "host" },
])(
  "checkpoint $operation preserves the target of a $linkAge folder link under $platformRules rules",
  ({ operation, linkAge, platformRules }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const windowsRules = platformRules === "Windows";
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-link-" });
      const cwd = path.join(root, "repo");
      const link = path.join(cwd, "nested", "共有 folder");
      const shared = path.join(root, "shared");
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(HostProcess.Platform, windowsRules ? "win32" : platform),
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            Effect.gen(function* () {
              // On Linux, check the Windows preflight before running Git, which handles links itself.
              if (
                platform !== "win32" &&
                windowsRules &&
                input.operation === "GitVcsDriver.checkpoints.restoreCheckpoint" &&
                input.args.includes(operation)
              ) {
                const info = yield* fs.lstat(link).pipe(Effect.option);
                assert.strictEqual(
                  Option.exists(info, (entry) => entry.type === "SymbolicLink"),
                  linkAge === "existing",
                );
              }
              return yield* vcsProcess.run(input);
            }),
        }),
      );
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["config", "core.autocrlf", "false"]);
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* fs.makeDirectory(shared);
      yield* fs.writeFileString(path.join(shared, "note.txt"), "shared\n");
      yield* fs.writeFileString(path.join(shared, "untouched.txt"), "keep\n");
      const makeLink = Effect.promise(() => NodeFSP.symlink(shared, link, "junction"));
      if (linkAge === "existing") {
        yield* makeLink;
        yield* git(["add", "nested"]);
      } else if (operation === "restore") {
        yield* fs.makeDirectory(link, { recursive: true });
        yield* fs.writeFileString(path.join(link, "note.txt"), "checkpoint\n");
        yield* git(["add", "nested"]);
        yield* git(["commit", "-m", "track note"]);
      }
      yield* TestClock.setTime(linkAge === "existing" ? 4_102_444_800_000 : 946_684_800_000);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      if (linkAge === "new") {
        if (operation === "restore") yield* fs.remove(link, { recursive: true });
        yield* makeLink;
      }
      const preRewindRef = CheckpointRef.make("refs/t3/checkpoints/pre-rewind-link");
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: preRewindRef,
        beforeRestoring: checkpointRef,
      });

      const restore = driver.checkpoints.restoreCheckpoint({
        cwd,
        checkpointRef,
        keepIgnoreRulesOf: preRewindRef,
        recoverableFrom: [preRewindRef],
      });
      if (operation === "restore" && linkAge === "new") {
        const lock = path.join(cwd, ".git", "index.lock");
        yield* fs.writeFileString(lock, "");
        const error = yield* Effect.flip(restore);
        assert.strictEqual(error._tag, "VcsProcessExitError");
        if (error._tag === "VcsProcessExitError") {
          assert.strictEqual(error.detail, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
        }
        assert.strictEqual((yield* fs.lstat(link)).type, "SymbolicLink");
        yield* fs.remove(lock);
      }
      assert.isTrue(yield* restore);
      assert.strictEqual(yield* fs.readFileString(path.join(shared, "note.txt")), "shared\n");
      assert.strictEqual(yield* fs.readFileString(path.join(shared, "untouched.txt")), "keep\n");
      if (linkAge === "existing") {
        assert.strictEqual((yield* fs.lstat(link)).type, "SymbolicLink");
      } else if (operation === "restore") {
        assert.strictEqual((yield* fs.lstat(link)).type, "Directory");
        assert.strictEqual(yield* fs.readFileString(path.join(link, "note.txt")), "checkpoint\n");
      } else {
        assert.isFalse(yield* fs.exists(link));
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["ignored", "ordinary", "ignored beside a large import"])(
  "restores a staged %s addition present before the turn",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
      yield* git(["worktree", "add", "-b", "task", cwd]);
      const file = path.join(cwd, "fixture.json");
      if (kind === "ignored beside a large import") {
        // Quoted as octal, each set of paths lists more than the 16 MiB output cap: one is
        // committed and later ignored, the other a staged import.
        // macOS allows 1,024 bytes in a whole path, so it needs more files instead of deeper ones.
        const [depth, files] = (yield* HostProcess.Platform) === "darwin" ? [3, 6000] : [12, 1500];
        const deep = path.join(...Array.from({ length: depth }, () => "記事資料集目録".repeat(12)));
        for (const folder of ["committed", "imported"]) {
          yield* fs.makeDirectory(path.join(cwd, folder, deep), { recursive: true });
          for (let index = 0; index < files; index++) {
            yield* fs.writeFileString(path.join(cwd, folder, deep, `${index}.txt`), "x\n");
          }
          yield* git(["-C", cwd, "add", "--", folder]);
          if (folder === "committed") yield* git(["-C", cwd, "commit", "-qm", "committed"]);
        }
      }
      if (kind !== "ordinary") {
        yield* fs.writeFileString(
          path.join(root, ".git", "info", "exclude"),
          "fixture.json\ncommitted/\n",
        );
      }
      yield* fs.writeFileString(file, "[]\n");
      yield* git(["-C", cwd, "add", "-f", "fixture.json"]);
      assert.equal((yield* git(["-C", cwd, "show", ":fixture.json"])).stdout, "[]\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "turn edit\n");
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.isTrue(yield* fs.exists(file));
      assert.equal(yield* fs.readFileString(file), "[]\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  "staged during the turn",
  "added with intent during the turn",
  "committed during the turn",
  "unignored and staged during the turn",
  "staged before a checkpoint that omitted it",
])("restoring keeps an ignored file from before the turn that was %s", (kind) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, ".gitignore"), "secrets/\n");
    yield* git(["add", ".gitignore"]);
    yield* git(["commit", "-m", "ignore secrets"]);
    yield* fs.makeDirectory(path.join(cwd, "secrets"));
    const file = path.join(cwd, "secrets", "鍵.env");
    yield* fs.writeFileString(file, "SECRET=1\n");
    if (kind === "staged before a checkpoint that omitted it") {
      // Checkpoints once left out what only the user's index held.
      yield* git(["add", "-f", "secrets"]);
      yield* git(["update-ref", checkpointRef, "HEAD"]);
    } else {
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.notInclude((yield* git(["ls-tree", "-r", checkpointRef])).stdout, "secrets/");
      if (kind === "unignored and staged during the turn") {
        yield* fs.remove(path.join(cwd, ".gitignore"));
        yield* git(["add", "-A"]);
      } else if (kind === "added with intent during the turn") {
        yield* git(["add", "-f", "-N", "secrets"]);
      } else {
        yield* git(["add", "-f", "secrets"]);
        if (kind === "committed during the turn") yield* git(["commit", "-m", "turn"]);
      }
    }
    yield* fs.writeFileString(path.join(cwd, "added.txt"), "turn\n");
    yield* git(["add", "added.txt"]);

    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));

    assert.equal(yield* fs.readFileString(file), "SECRET=1\n");
    assert.isTrue(yield* fs.exists(path.join(cwd, ".gitignore")));
    assert.strictEqual(
      yield* fs.exists(path.join(cwd, "added.txt")),
      kind === "staged before a checkpoint that omitted it",
    );
    assert.equal((yield* git(["diff", "--cached", "--name-only"])).stdout, "");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "puts a linked split index back with its own time",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["config", "core.splitIndex", "true"]);
      yield* fs.writeFileString(path.join(cwd, "staged.txt"), "staged\n");
      yield* git(["add", "staged.txt"]);
      const index = path.join(cwd, ".git", "index");
      const actual = path.join(cwd, ".git", "actual-index");
      yield* fs.rename(index, actual);
      yield* fs.symlink("actual-index", index);
      yield* fs.utimes(actual, 1_000_000_000, 1_000_000_000);

      const restoreIndex = yield* driver.checkpoints.snapshotIndex({ cwd });
      yield* git(["reset", "--quiet"]);
      yield* restoreIndex;

      assert.equal(yield* fs.readLink(index), "actual-index");
      const { mtime } = yield* fs.stat(actual);
      assert.equal(Option.getOrThrow(mtime).getTime(), 1_000_000_000_000);
      assert.equal((yield* git(["show", ":staged.txt"])).stdout, "staged\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("puts back only what its own folder had staged", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    const write = (file: string, contents: string) =>
      fs
        .makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(path.join(cwd, file), contents)));
    const other = ["other/日本 語.txt", "other/gone.txt", "mine/nested/a.txt"];
    for (const file of ["mine/a.txt", "mine/skipped.txt", ...other]) yield* write(file, "old\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "folders"]);
    yield* write("mine/a.txt", "staged\n");
    yield* write("mine/added.txt", "added\n");
    yield* git(["add", "mine"]);
    yield* git(["update-index", "--skip-worktree", "mine/skipped.txt"]);

    const restoreIndex = yield* driver.checkpoints.snapshotIndex({
      cwd: path.join(cwd, "mine"),
      excludePaths: ["nested"],
    });
    yield* git(["reset", "--quiet", "--", "mine"]);
    // Meanwhile, work in the repository's other folders stages changes of its own.
    yield* write("other/日本 語.txt", "theirs\n");
    yield* write("other/new.txt", "theirs\n");
    yield* write("mine/nested/a.txt", "theirs\n");
    yield* git(["add", "other", "mine/nested"]);
    yield* git(["rm", "--cached", "--quiet", "other/gone.txt"]);
    yield* git(["update-index", "--assume-unchanged", "file.txt"]);
    yield* restoreIndex;

    assert.deepEqual(
      (yield* git(["-c", "core.quotePath=false", "diff", "--cached", "--name-status"])).stdout
        .trim()
        .split("\n"),
      [
        "M\tmine/a.txt",
        "A\tmine/added.txt",
        "M\tmine/nested/a.txt",
        "D\tother/gone.txt",
        "A\tother/new.txt",
        "M\tother/日本 語.txt",
      ],
    );
    assert.equal((yield* git(["show", ":mine/a.txt"])).stdout, "staged\n");
    assert.equal((yield* git(["show", ":mine/nested/a.txt"])).stdout, "theirs\n");
    // The folder's own flags come back, and the others keep theirs.
    const flagged = (yield* git(["ls-files", "-v"])).stdout
      .split("\n")
      .filter((line) => line !== "" && !line.startsWith("H "));
    assert.deepEqual(flagged, ["h file.txt", "S mine/skipped.txt"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("leaves the staging of a repository below an excluded folder alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    // Not in .gitmodules, so the copies follow the index's gitlinks. "nested-too" only looks nested.
    for (const name of ["nested/deep", "nested-too"]) {
      yield* git(["init", name]);
      const commit = ["commit", "--allow-empty", "-m", "initial"];
      yield* git(["-C", name, "-c", "user.name=T", "-c", "user.email=t@test.com", ...commit]);
      yield* git(["add", name]);
      yield* fs.writeFileString(path.join(cwd, name, "a.txt"), "a\n");
    }
    yield* git(["-C", "nested-too", "add", "a.txt"]);
    const restoreIndex = yield* driver.checkpoints.snapshotIndex({
      cwd,
      excludePaths: ["nested/"],
    });
    yield* git(["-C", "nested-too", "reset", "--quiet"]);
    yield* git(["-C", "nested/deep", "add", "a.txt"]);
    yield* restoreIndex;
    assert.equal((yield* git(["-C", "nested/deep", "show", ":a.txt"])).stdout, "a\n");
    assert.equal((yield* git(["-C", "nested-too", "show", ":a.txt"])).stdout, "a\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("puts staging back for a folder that is gone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    const mine = path.join(cwd, "mine");
    yield* fs.makeDirectory(mine);
    yield* fs.writeFileString(path.join(mine, "a.txt"), "staged\n");
    yield* git(["add", "mine"]);
    const restoreIndex = yield* driver.checkpoints.snapshotIndex({ cwd: mine });
    yield* git(["reset", "--quiet"]);
    yield* git(["update-index", "--assume-unchanged", "file.txt"]);
    yield* fs.remove(mine, { recursive: true });
    yield* restoreIndex;
    assert.equal((yield* git(["show", ":mine/a.txt"])).stdout, "staged\n");
    assert.include((yield* git(["ls-files", "-v"])).stdout, "h file.txt");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("keeps another folder's merge conflict when putting its own staging back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.makeDirectory(path.join(cwd, "mine"));
    yield* fs.writeFileString(path.join(cwd, "mine", "a.txt"), "staged\n");
    yield* git(["add", "mine"]);
    const restoreIndex = yield* driver.checkpoints.snapshotIndex({ cwd: path.join(cwd, "mine") });
    yield* git(["reset", "--quiet", "--", "mine"]);
    const oid = (yield* git(["rev-parse", ":file.txt"])).stdout.trim();
    yield* driver.execute({
      operation: "test",
      cwd,
      args: ["update-index", "--index-info"],
      stdin: `0 ${oid}\tfile.txt\n${[1, 2, 3].map((stage) => `100644 ${oid} ${stage}\tfile.txt\n`).join("")}`,
    });
    yield* restoreIndex;
    assert.deepEqual((yield* git(["status", "--porcelain"])).stdout.trim().split("\n"), [
      "UU file.txt",
      "A  mine/a.txt",
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// it.live: the age of the leftovers is compared with the real clock.
it.live("clears the index copies a stopped rewind left, and nothing else", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    yield* makeCheckpointFixture(driver, cwd);
    const leftover = Effect.fnUntraced(function* (name: string, files: ReadonlyArray<string>) {
      const folder = path.join(cwd, ".git", name);
      yield* fs.makeDirectory(folder);
      for (const file of files) yield* fs.writeFileString(path.join(folder, file), "x");
      return folder;
    });
    const old = 1_000_000_000;
    for (const [name, files] of [
      ["t3code-rewind-index-aaaaaa", ["index"]],
      ["t3code-rewind-index-bbbbbb", ["index", "index.lock"]],
      ["t3code-rewind-index-cccccc", ["index", "notes.txt"]],
      ["t3code-rewind-index-mine-too", ["index"]],
      ["t3code-commit-index-dddddd", ["index"]],
    ] as const) {
      yield* fs.utimes(yield* leftover(name, files), old, old);
    }
    // Another rewind's, which may still be running.
    yield* leftover("t3code-rewind-index-eeeeee", ["index"]);

    yield* driver.checkpoints.snapshotIndex({ cwd }).pipe(Effect.asVoid, Effect.scoped);

    assert.deepEqual(
      (yield* fs.readDirectory(path.join(cwd, ".git")))
        .filter((name) => name.startsWith("t3code-"))
        .toSorted(),
      [
        "t3code-commit-index-dddddd",
        "t3code-rewind-index-cccccc",
        "t3code-rewind-index-eeeeee",
        "t3code-rewind-index-mine-too",
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live("retries a briefly locked index when putting it back", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    let refusals = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        writeFile: (file, data, options) =>
          Effect.suspend(() =>
            file.endsWith("index.lock") && refusals++ === 0
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "AlreadyExists",
                    module: "FileSystem",
                    method: "writeFile",
                    pathOrDescriptor: file,
                  }),
                )
              : fs.writeFile(file, data, options),
          ),
      }),
    );
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, "staged.txt"), "staged\n");
    yield* git(["add", "staged.txt"]);
    const restoreIndex = yield* driver.checkpoints.snapshotIndex({ cwd });
    yield* git(["reset", "--quiet"]);
    yield* restoreIndex;
    assert.equal(refusals, 2);
    assert.equal((yield* git(["show", ":staged.txt"])).stdout, "staged\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["copy", "update-index", "submodule", "unreadable index"])(
  "refuses to go on without a copy of what is staged after a failure of %s",
  (failing) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const process = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          copyFile: (from, to) =>
            failing === "copy"
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Unknown",
                    module: "FileSystem",
                    method: "copyFile",
                    pathOrDescriptor: from,
                  }),
                )
              : fs.copyFile(from, to),
        }),
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            input.args.includes(failing)
              ? Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: "git",
                    cwd: input.cwd,
                    timeoutMs: 1,
                  }),
                )
              : process.run(input),
        }),
      );
      yield* makeCheckpointFixture(driver, cwd);
      if (failing === "unreadable index") {
        yield* fs.writeFileString(path.join(cwd, ".git", "index"), "not an index");
      }
      const result = yield* Effect.result(driver.checkpoints.snapshotIndex({ cwd }));
      assert.equal(result._tag, "Failure");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live("copies an index that was briefly busy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    let copies = 0;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        copyFile: (from, to) =>
          Effect.suspend(() =>
            copies++ === 0
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "Busy",
                    module: "FileSystem",
                    method: "copyFile",
                    pathOrDescriptor: from,
                  }),
                )
              : fs.copyFile(from, to),
          ),
      }),
    );
    yield* makeCheckpointFixture(driver, cwd);
    yield* yield* driver.checkpoints.snapshotIndex({ cwd });
    assert.equal(copies, 2);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("copies nested checkouts .gitmodules does not name, skipping an unreadable index", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    for (const name of ["broken", "embedded"]) {
      yield* git(["init", name]);
      yield* git([
        "-C",
        name,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@test.com",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ]);
      yield* git(["add", name]);
    }
    const file = path.join(cwd, "embedded", "staged.txt");
    yield* fs.writeFileString(file, "staged\n");
    yield* git(["-C", "embedded", "add", "staged.txt"]);
    const broken = path.join(cwd, "broken", ".git", "index");
    yield* fs.writeFileString(broken, "not an index");

    const restoreIndex = yield* driver.checkpoints.snapshotIndex({ cwd });
    yield* git(["-C", "embedded", "reset", "--quiet"]);
    yield* restoreIndex;

    assert.equal((yield* git(["-C", "embedded", "show", ":staged.txt"])).stdout, "staged\n");
    assert.equal(yield* fs.readFileString(broken), "not an index");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// it.live: the lock held below is retried on the real clock.
it.live("puts nested submodules' staged files back even when another folder fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      driver
        .execute({
          operation: "test",
          cwd,
          args: [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@test.com",
            "-c",
            "protocol.file.allow=always",
            ...args,
          ],
        })
        .pipe(Effect.map((result) => result.stdout));
    for (const [name, child] of [["inner"], ["middle", "inner"], ["root", "middle"]] as const) {
      const repository = path.join(parent, name);
      yield* fs.makeDirectory(repository);
      yield* git(repository, ["init"]);
      yield* git(repository, ["commit", "--allow-empty", "-m", "initial"]);
      if (child === undefined) continue;
      yield* git(repository, ["submodule", "add", path.join(parent, child), child]);
      yield* git(repository, ["commit", "-m", "submodule"]);
    }
    const root = path.join(parent, "root");
    yield* git(root, ["submodule", "update", "--init", "--recursive"]);
    const inner = path.join(root, "middle", "inner");
    yield* fs.writeFileString(path.join(inner, "staged.txt"), "staged\n");
    yield* git(inner, ["add", "staged.txt"]);

    const restoreIndex = yield* driver.checkpoints.snapshotIndex({ cwd: root });
    yield* git(inner, ["reset", "--quiet"]);
    yield* fs.writeFileString(path.join(root, ".git", "index.lock"), "");
    const result = yield* Effect.result(restoreIndex);

    assert.equal(result._tag, "Failure");
    assert.equal(yield* git(inner, ["show", ":staged.txt"]), "staged\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("keeps a force-added ignored file in later captures only while it stays staged", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const file = path.join(cwd, "fixture.json");
    yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "fixture.json\n");
    yield* fs.writeFileString(file, "[]\n");
    yield* git(["add", "-f", "fixture.json"]);
    const captured = (turn: number) =>
      Effect.gen(function* () {
        const ref = CheckpointRef.make(checkpointRef.replace(/[^/]+$/, String(turn)));
        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref });
        return (yield* git(["ls-tree", "-r", "--name-only", ref])).stdout.split("\n");
      });

    assert.include(yield* captured(1), "fixture.json");
    yield* fs.writeFileString(file, "[1]\n");
    assert.include(yield* captured(2), "fixture.json");
    yield* git(["rm", "--cached", "--force", "--quiet", "fixture.json"]);
    assert.notInclude(yield* captured(3), "fixture.json");
    assert.equal(yield* fs.readFileString(file), "[1]\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("lists a checkpoint's paths as the folder names them", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.makeDirectory(path.join(cwd, "a b"));
    yield* fs.writeFileString(path.join(cwd, "a b", "日本.txt"), "x\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    const list = (folder: string) =>
      driver.checkpoints
        .listCheckpointPaths({ cwd: folder, checkpointRef })
        .pipe(Effect.map((paths) => [...paths].toSorted()));
    assert.deepEqual(yield* list(cwd), ["a b/日本.txt", "file.txt"]);
    assert.deepEqual(yield* list(path.join(cwd, "a b")), ["日本.txt"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores empty checkpoints without changing paths outside the workspace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-empty-checkpoint-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        // Exercise the post-restore case check even on case-sensitive CI volumes.
        yield* runGit(root, ["config", "core.ignoreCase", "true"]);
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "original\n");
        yield* runGit(root, ["add", "."]);
      }
      yield* runGit(root, ["commit", "--allow-empty", "-m", "initial"]);
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(root, ".git", "info", "exclude"),
        "ignored.txt\n",
      );
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/empty");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "changed\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      for (const staged of [false, true]) {
        const addedPath = path.join(cwd, "added.txt");
        yield* fileSystem.writeFileString(addedPath, "new\n");
        if (staged) yield* runGit(cwd, ["add", "added.txt"]);
        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            fallbackToHead: false,
          }),
        );
        assert.isTrue(yield* fileSystem.exists(cwd));
        assert.isFalse(yield* fileSystem.exists(addedPath));
      }
      yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "keep\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "untracked"));
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "file.txt"), "remove\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", ".gitignore"), "hidden.txt\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "hidden.txt"), "remove\n");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "ignored.txt")), "keep\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "untracked")));
      if (nested) {
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(root, "outside.txt")),
          "changed\n",
        );
        const staged = yield* driver.execute({
          operation: "test",
          cwd: root,
          args: ["diff", "--cached", "--name-only"],
        });
        assert.strictEqual(staged.stdout.trim(), "outside.txt");
      }
      yield* fileSystem.writeFileString(path.join(cwd, "checkpoint.txt"), "checkpoint\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "checkpoint.txt"), "later\n");
      let deepest = cwd;
      for (let depth = 0; depth < 4; depth++) {
        yield* fileSystem.writeFileString(path.join(deepest, ".gitignore"), "d/.gitignore\n");
        deepest = path.join(deepest, "d");
        yield* fileSystem.makeDirectory(deepest);
      }
      yield* fileSystem.writeFileString(path.join(deepest, ".gitignore"), "hidden.txt\n");
      yield* fileSystem.writeFileString(path.join(deepest, "hidden.txt"), "keep\n");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(deepest, "hidden.txt")),
        "keep\n",
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "checkpoint.txt")),
        "checkpoint\n",
      );
      assert.strictEqual(
        (yield* driver.execute({
          operation: "test",
          cwd,
          args: ["diff", "--cached", "--name-only", "--", "."],
        })).stdout,
        "",
      );
      if (nested) {
        assert.strictEqual(
          (yield* driver.execute({
            operation: "test",
            cwd: root,
            args: ["diff", "--cached", "--name-only"],
          })).stdout.trim(),
          "outside.txt",
        );
      }
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a timed-out first checkpoint prepares blobs without publishing a stale snapshot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* runGit(cwd, ["init"]);
    const file = path.join(cwd, "work.txt");
    yield* fs.writeFileString(file, "first");
    const live = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          input.args.includes("add") && (input.timeoutMs ?? 30_000) <= 30_000
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "git",
                  cwd,
                  timeoutMs: 30_000,
                }),
              )
            : live.run(input),
      }),
    );
    const git = (args: string[]) =>
      driver
        .execute({ operation: "test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const oid = yield* git(["hash-object", "work.txt"]);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/first");
    const jobs: Array<Effect.Effect<void, VcsError>> = [];
    const failed = yield* Effect.flip(
      driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef,
        onStagingTimeout: (job) => jobs.push(job),
      }),
    );
    assert.strictEqual(failed._tag, "VcsProcessTimeoutError");
    assert.lengthOf(jobs, 1);
    yield* jobs[0]!;
    assert.strictEqual(yield* git(["cat-file", "blob", oid]), "first");
    assert.strictEqual(yield* git(["for-each-ref"]), "");
    assert.strictEqual(yield* git(["ls-files"]), "");

    yield* fs.writeFileString(file, "edited since preparation");
    const next = yield* GitVcsDriver.makeVcsDriverShape();
    yield* next.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual(
      yield* git(["show", `${checkpointRef}:work.txt`]),
      "edited since preparation",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a capture after a timed-out one does not filter unchanged files again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-timeout-filter-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const filtered = path.join(sandbox, "filtered.log");
    const filter = path.join(sandbox, "clean.cjs");
    yield* fs.writeFileString(
      filter,
      `require('node:fs').appendFileSync(${JSON.stringify(filtered)}, 'run\\n'); process.stdin.pipe(process.stdout);`,
    );
    const state = { timeOut: false };
    const driver = yield* makeDriverTimingOut(state);
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    yield* runGit(cwd, ["config", "filter.counted.clean", `"${process.execPath}" "${filter}"`]);
    yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.bin filter=counted\n");
    const asset = path.join(cwd, "asset.bin");
    yield* fs.writeFileString(asset, "asset\n");
    yield* fs.utimes(asset, 1_700_000_000, 1_700_000_000);
    yield* runGit(cwd, ["add", "-A"]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);

    const jobs: Array<Effect.Effect<void, VcsError>> = [];
    const checkpoint = (turn: number) =>
      driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: CheckpointRef.make(`refs/t3/checkpoints/filtered/turn/${turn}`),
        onStagingTimeout: (job) => jobs.push(job),
      });
    yield* checkpoint(1);

    // Same content with new stat data. The user's index is refreshed; the kept one is not.
    yield* fs.utimes(asset, 1_700_000_100, 1_700_000_100);
    yield* runGit(cwd, ["status"]);
    state.timeOut = true;
    assert.strictEqual((yield* Effect.flip(checkpoint(2)))._tag, "VcsProcessTimeoutError");
    assert.lengthOf(jobs, 1);
    yield* jobs[0]!;
    state.timeOut = false;

    yield* fs.writeFileString(filtered, "");
    yield* checkpoint(3);
    assert.strictEqual(yield* fs.readFileString(filtered), "");

    // An edit made after the preparation still reaches the next checkpoint.
    yield* fs.writeFileString(asset, "edited since\n");
    yield* checkpoint(4);
    const captured = yield* driver.execute({
      operation: "test",
      cwd,
      args: ["show", "refs/t3/checkpoints/filtered/turn/4:asset.bin"],
    });
    assert.strictEqual(captured.stdout, "edited since\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores a checkpoint with a non-ASCII filename before the first commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unborn-restore-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "staged\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "说明.txt"), "original\n");
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unborn");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "说明.txt"), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "added.txt"), "new\n");

      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );

      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "说明.txt")),
        "original\n",
      );
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added.txt")));
      const staged = yield* driver.execute({
        operation: "test",
        cwd: root,
        args: ["diff", "--cached", "--name-only"],
      });
      assert.strictEqual(staged.stdout.trim(), nested ? "outside.txt" : "");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Fails only on a case-insensitive volume (Windows, macOS), where Git sets core.ignorecase.
it.effect("restores files renamed afterwards to a lowercase spelling", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-case-rename-restore-" });
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "Components"));
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "button\n");
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Card.tsx"), "card\n");
    yield* fileSystem.writeFileString(path.join(cwd, "Utils.ts"), "utils\n");
    yield* runGit(cwd, ["add", "-A"]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "edited\n");
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/case-rename");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    // A one-step case-only `git mv` of a folder fails on a case-insensitive volume.
    yield* runGit(cwd, ["mv", "Components", "renaming"]);
    yield* runGit(cwd, ["mv", "renaming", "components"]);
    yield* runGit(cwd, ["mv", "Utils.ts", "renaming.ts"]);
    yield* runGit(cwd, ["mv", "renaming.ts", "utils.ts"]);
    yield* runGit(cwd, ["commit", "-m", "lowercase"]);

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );

    assert.deepStrictEqual((yield* fileSystem.readDirectory(cwd)).toSorted(), [
      ".git",
      "Components",
      "Utils.ts",
    ]);
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "Components", "Button.tsx")),
      "edited\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "Components", "Card.tsx")),
      "card\n",
    );
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "Utils.ts")), "utils\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores edits to skip-worktree files whose checkpoint content matches HEAD", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skip-worktree-restore-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const skippedPath = path.join(cwd, "skipped.txt");
    yield* fileSystem.writeFileString(skippedPath, "original\n");
    yield* git(["add", "skipped.txt"]);
    yield* git(["commit", "-m", "add skipped file"]);
    yield* git(["update-index", "--skip-worktree", "skipped.txt"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fileSystem.writeFileString(skippedPath, "later\n");

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );

    assert.strictEqual(yield* fileSystem.readFileString(skippedPath), "original\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("sparse restore rewrites manual skip-worktree files and keeps exclusions absent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    // One byte per chunk, so the index listing splits inside every record.
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          const onStdoutChunk = input.onStdoutChunk;
          return liveProcess.run(
            onStdoutChunk === undefined
              ? input
              : {
                  ...input,
                  onStdoutChunk: (chunk) => {
                    for (let index = 0; index < chunk.length; index++)
                      onStdoutChunk(chunk.subarray(index, index + 1));
                  },
                },
          );
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sparse-restore-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    for (const name of ["in/normal", "in/skipped", "in/s space", "out/deep/absent", "out/stray"]) {
      yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, name), "original\n");
    }
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "sparse fixture"]);
    yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    // Keeps Git from clearing the bit on files that are present.
    yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
    yield* git(["update-index", "--skip-worktree", "in/skipped", "in/s space"]);
    const captureCwd = path.join(cwd, "in");
    yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
    yield* fs.writeFileString(path.join(cwd, "in/skipped"), "later\n");
    yield* fs.writeFileString(path.join(cwd, "in/s space"), "later\n");
    yield* fs.writeFileString(path.join(cwd, "in/normal"), "later\n");

    for (const restoreCwd of [captureCwd, cwd]) {
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd: restoreCwd,
          checkpointRef,
          fallbackToHead: false,
        }),
      );
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/skipped")), "original\n");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/s space")), "original\n");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/normal")), "original\n");
      assert.isFalse(yield* fs.exists(path.join(cwd, "out")));
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores and deletes checkpoints inside populated submodules", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd, args });
    const makeRepository = Effect.fn("makeRepository")(function* (prefix: string) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["config", "user.email", "test@test.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "initial"]);
      return cwd;
    });
    const nested = yield* makeRepository("t3-submodule-nested-");
    const library = yield* makeRepository("t3-submodule-library-");
    const addSubmodule = (cwd: string, url: string, name: string) =>
      git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", url, name]).pipe(
        Effect.andThen(git(cwd, ["commit", "-m", `add ${name}`])),
      );
    yield* addSubmodule(library, nested, "nested");
    const root = yield* makeRepository("t3-submodule-root-");
    yield* addSubmodule(root, library, "library");
    yield* git(root, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    const files = ["file.txt", "library/file.txt", "library/nested/file.txt"].map((file) =>
      path.join(root, file),
    );
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/submodules");
    yield* fileSystem.writeFileString(files[1]!, "captured\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef });
    // The root ref alone would not carry the submodules' own refs.
    const copyRef = CheckpointRef.make("refs/t3/checkpoints/submodules-copy");
    assert.isFalse(
      yield* driver.checkpoints.copyCheckpointRef({
        cwd: root,
        fromCheckpointRef: checkpointRef,
        toCheckpointRef: copyRef,
      }),
    );
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: copyRef }),
    );

    for (const file of files) {
      yield* fileSystem.writeFileString(file, "changed\n");
      yield* fileSystem.writeFileString(`${file}.added`, "new\n");
    }
    yield* fileSystem.remove(path.join(root, ".gitmodules"));
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({
        cwd: root,
        excludePaths: [".gitmodules"],
        checkpointRef,
        fallbackToHead: false,
      }),
    );

    assert.deepStrictEqual(
      yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
      ["original\n", "captured\n", "original\n"],
    );
    for (const file of files) assert.isFalse(yield* fileSystem.exists(`${file}.added`));

    yield* git(root, ["rm", "--", ".gitmodules"]);
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [checkpointRef] });
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      const ref = yield* git(cwd, ["for-each-ref", "refs/t3"]);
      assert.strictEqual(ref.stdout, "");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A rewind deletes refs in every repository of a project; most hold no submodules.
it.effect("deletes checkpoint refs without walking submodules in a repository that has none", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const commands: Array<ReadonlyArray<string>> = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          commands.push(input.args);
          return liveProcess.run(input);
        },
      }),
    );
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-delete-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    commands.length = 0;

    yield* driver.checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [checkpointRef] });

    assert.strictEqual((yield* git(["for-each-ref", "refs/t3"])).stdout, "");
    assert.deepStrictEqual(
      commands.filter((args) => args.includes("submodule")),
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([false, true])(
  "clears checkpoint refs beside a clone that .gitmodules does not name (submodule too: %s)",
  (withSubmodule) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-gitlink-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const clones = withSubmodule ? ["plain", "library"] : ["plain"];
      yield* git(["clone", "--no-hardlinks", ".", "plain"]);
      yield* git(["add", "plain"]);
      if (withSubmodule) {
        const url = path.join(cwd, "plain");
        yield* git(["-c", "protocol.file.allow=always", "submodule", "add", url, "library"]);
      }
      const folders = [cwd, ...clones.map((clone) => path.join(cwd, clone))];
      const prefix = "refs/t3/checkpoints/cleared";
      const inFolder = (folder: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test", cwd: folder, args });
      for (const folder of folders) {
        yield* inFolder(folder, ["update-ref", `${prefix}/ordinal/0`, "HEAD"]);
      }
      yield* driver.checkpoints.clearCheckpointRefs({ cwd, prefixes: [prefix] });
      for (const folder of folders) {
        assert.strictEqual((yield* inFolder(folder, ["for-each-ref", "refs/t3"])).stdout, "");
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("clears every checkpoint ref below a prefix, and fails when one stays", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-clear-" });
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    const prefix = "refs/t3/checkpoints/cleared";
    const kept = "refs/t3/checkpoints/cleared-other/ordinal/0";
    const head = (yield* git(["symbolic-ref", "HEAD"])).stdout.trim();
    for (const ref of [`${prefix}/ordinal/0`, `${prefix}/ordinal/1-start`, kept]) {
      yield* git(["update-ref", ref, "HEAD"]);
    }
    yield* git(["symbolic-ref", `${prefix}/pre-rewind`, head]);
    const refs = git(["for-each-ref", "--format=%(refname)", "refs/t3"]).pipe(
      Effect.map((result) => result.stdout.trim().split("\n")),
    );

    const lock = `${cwd}/.git/${prefix}/ordinal/0.lock`;
    yield* fileSystem.writeFileString(lock, "");
    const blocked = yield* Effect.result(
      driver.checkpoints.clearCheckpointRefs({ cwd, prefixes: [prefix] }),
    );
    assert.strictEqual(blocked._tag, "Failure");
    assert.include(yield* refs, `${prefix}/ordinal/0`);

    yield* fileSystem.remove(lock);
    yield* driver.checkpoints.clearCheckpointRefs({ cwd, prefixes: [prefix] });
    assert.deepStrictEqual(yield* refs, [kept]);
    yield* git(["rev-parse", "--verify", head]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("copies a checkpoint under another name without making a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-copy-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const commitOf = (ordinal: number) =>
      git(["rev-parse", ref(ordinal)]).pipe(Effect.map((result) => result.stdout));
    yield* git(["commit", "--quiet", "--all", "-m", "clean"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(2) });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(5) });
    const existing = yield* commitOf(5);
    const copy = (from: number, to: number) =>
      driver.checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(to),
      });

    assert.isTrue(yield* copy(2, 4));
    assert.strictEqual(yield* commitOf(4), yield* commitOf(2));
    // An existing checkpoint is kept, and a missing source copies nothing.
    assert.isTrue(yield* copy(2, 5));
    assert.strictEqual(yield* commitOf(5), existing);
    assert.isFalse(yield* copy(1, 6));
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(6) }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { name: "a tracked file was edited", write: "file.txt", args: [] },
  { name: "a file was added", write: "added.txt", args: [] },
  { name: "an edit was staged", write: "file.txt", args: ["add", "."] },
  {
    name: "an edit was committed",
    write: "file.txt",
    args: ["commit", "--quiet", "--all", "-m", "next"],
  },
  {
    name: "HEAD moved without changing files",
    write: undefined,
    args: ["commit", "--quiet", "--allow-empty", "-m", "next"],
  },
])("declines to copy a checkpoint once $name", ({ write, args }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-stale-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["commit", "--quiet", "--all", "-m", "clean"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    if (write !== undefined) {
      yield* fileSystem.writeFileString(path.join(cwd, write), "by hand\n");
    }
    if (args.length > 0) yield* git(args);
    const copyRef = CheckpointRef.make("refs/t3/checkpoints/stale-copy");

    assert.isFalse(
      yield* driver.checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: checkpointRef,
        toCheckpointRef: copyRef,
      }),
    );
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: copyRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("declines to copy a checkpoint of uncommitted work, which it does not compare", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-dirty-" });
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.isFalse(
      yield* driver.checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: checkpointRef,
        toCheckpointRef: CheckpointRef.make("refs/t3/checkpoints/dirty-copy"),
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "checkpoint capture rebuilds its kept index when global attributes only Git can locate change",
  (ctx) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const hostEnv = yield* HostProcess.Environment;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-home-" });
      const attributes = path.join(home, ".config", "git", "attributes");
      yield* fileSystem.makeDirectory(path.dirname(attributes), { recursive: true });
      yield* fileSystem.writeFileString(attributes, "");
      // Git for Windows derives HOME from USERPROFILE, which the fingerprint does not read.
      // Elsewhere only the child gets HOME, so again only Git knows where to look.
      // libuv restores HOMEDRIVE and HOMEPATH when unset, so they are emptied.
      const gitHome: NodeJS.ProcessEnv =
        platform === "win32"
          ? { HOME: undefined, HOMEDRIVE: "", HOMEPATH: "", USERPROFILE: home }
          : { HOME: home };
      let rebuilt = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("read-tree")) rebuilt++;
            return liveProcess.run({
              ...input,
              env: { ...input.env, XDG_CONFIG_HOME: undefined, ...gitHome },
            });
          },
        }),
      );
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-capture-attributes-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["config", "core.autocrlf", "false"]);
      const located = yield* driver.execute({
        operation: "checkpoint-test",
        cwd,
        args: ["var", "GIT_ATTR_GLOBAL"],
        allowNonZeroExit: true,
      });
      if (located.exitCode !== 0) return ctx.skip("Git 2.41 or later locates the attributes file.");
      yield* fileSystem.writeFileString(path.join(cwd, "crlf.txt"), "line\r\n");
      const capture = driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }).pipe(
        Effect.provideService(HostProcess.Environment, {
          ...hostEnv,
          HOME: undefined,
          XDG_CONFIG_HOME: undefined,
        }),
      );
      yield* capture;
      yield* capture;
      rebuilt = 0;
      yield* capture;
      assert.strictEqual(rebuilt, 0);

      yield* fileSystem.writeFileString(attributes, "*.txt text eol=lf\n");
      yield* capture;

      assert.isAbove(rebuilt, 0);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:crlf.txt`])).stdout, "line\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// The real VCS process, spawning `command` wherever the driver runs git.
const vcsProcessSpawning = (command: string) =>
  Layer.effect(
    VcsProcess.VcsProcess,
    Effect.map(VcsProcess.make, (vcsProcess) =>
      VcsProcess.VcsProcess.of({ run: (input) => vcsProcess.run({ ...input, command }) }),
    ),
  ).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("GitVcsDriver treats a missing git executable as outside any repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-missing-git-" });
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provide(vcsProcessSpawning(path.join(cwd, "git"))),
    );

    assert.strictEqual(yield* driver.isInsideWorkTree(cwd), false);
    assert.strictEqual(yield* driver.detectRepository(cwd), null);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "GitVcsDriver detects a repository whose path contains a newline",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-newline-repo-" });
      const cwd = path.join(parent, "multi\nline");
      yield* fileSystem.makeDirectory(cwd);
      yield* runGit(cwd, ["init"]);
      const driver = yield* GitVcsDriver.makeVcsDriverShape();

      const repository = yield* driver.detectRepository(cwd);
      assert.strictEqual(repository?.rootPath, yield* fileSystem.realPath(cwd));
      assert.strictEqual(repository?.metadataPath, ".git");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "GitVcsDriver keeps whitespace at the end of repository paths",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-edge-space-repo-" });
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      // The newline name takes the per-path fallback; the others take the one-spawn answer.
      for (const name of ["repo ", "repo\r", "multi\nline "]) {
        const cwd = path.join(parent, name);
        const gitDir = path.join(parent, `${name.replace("\n", "")} metadata\u00a0`);
        yield* fileSystem.makeDirectory(cwd);
        yield* runGit(cwd, ["init", `--separate-git-dir=${gitDir}`]);

        const repository = yield* driver.detectRepository(cwd);
        assert.strictEqual(repository?.rootPath, yield* fileSystem.realPath(cwd));
        assert.strictEqual(repository?.metadataPath, yield* fileSystem.realPath(gitDir));
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "GitVcsDriver still fails detection when git exists but cannot be spawned",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // A file without the execute bit fails to spawn with a permission error.
      const notExecutable = yield* fileSystem.makeTempFileScoped({ prefix: "t3-git-" });
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provide(vcsProcessSpawning(notExecutable)),
      );

      const error = yield* driver.isInsideWorkTree(process.cwd()).pipe(Effect.flip);
      assert.strictEqual(error._tag, "VcsProcessSpawnError");
      const detectionError = yield* driver.detectRepository(process.cwd()).pipe(Effect.flip);
      assert.strictEqual(detectionError._tag, "VcsProcessSpawnError");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("GitVcsDriver fails repository probes when git cannot read the repository config", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-bad-config-" });
    // The included file's path appears in Git's message and must not read as "no repository".
    const includeDir = path.join(root, "not a git repository");
    yield* fileSystem.makeDirectory(includeDir);
    yield* fileSystem.writeFileString(path.join(includeDir, "included"), "invalid config\n");
    const configs = {
      direct: "invalid config\n",
      included: `[include]\n\tpath = ${path.join(includeDir, "included")}\n`,
    };
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/bad-config/0");

    for (const [name, config] of Object.entries(configs)) {
      const cwd = path.join(root, name);
      yield* fileSystem.makeDirectory(cwd);
      yield* runGit(cwd, ["init"]);
      yield* fileSystem.writeFileString(path.join(cwd, ".git", "config"), config);
      const outcomes = {
        isInsideWorkTree: Exit.isFailure(yield* Effect.exit(driver.isInsideWorkTree(cwd))),
        detectRepository: Exit.isFailure(yield* Effect.exit(driver.detectRepository(cwd))),
        hasCheckpointRef: Exit.isFailure(
          yield* Effect.exit(driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef })),
        ),
      };
      assert.deepStrictEqual(
        outcomes,
        { isInsideWorkTree: true, detectRepository: true, hasCheckpointRef: true },
        `a bad ${name} config is an operational failure, not an absent repository or ref`,
      );
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver names a core.worktree that moves the work tree out of the repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stray-core-worktree-" });
    const cwd = path.join(root, "repo");
    const linked = path.join(root, "linked");
    yield* fileSystem.makeDirectory(cwd);
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    yield* runGit(cwd, ["worktree", "add", "-b", "feature", linked]);
    yield* runGit(cwd, ["config", "--local", "core.worktree", linked]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    for (const exit of [
      yield* Effect.exit(Effect.asVoid(driver.isInsideWorkTree(cwd))),
      yield* Effect.exit(Effect.asVoid(driver.detectRepository(cwd))),
    ]) {
      assert.isTrue(Exit.isFailure(exit), "a misconfigured repository is not an absent one");
      assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "core.worktree");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver reports no repository for a deleted cwd or a bare repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-no-work-tree-" });
    const bare = path.join(root, "bare.git");
    yield* fileSystem.makeDirectory(bare);
    yield* runGit(bare, ["init", "--bare"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    for (const cwd of [path.join(root, "deleted"), bare]) {
      assert.equal(yield* driver.isInsideWorkTree(cwd), false, cwd);
      assert.equal(yield* driver.detectRepository(cwd), null, cwd);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver reports when Git redirects the work tree away from the project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-redirected-work-tree-" });
    const cwd = path.join(root, "project");
    const other = path.join(root, "other");
    yield* fileSystem.makeDirectory(cwd);
    yield* fileSystem.makeDirectory(other);
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "--local", "core.worktree", other]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    assert.isNull(yield* driver.detectRepository(path.join(cwd, ".git")));
    const error = yield* driver.detectRepository(cwd).pipe(Effect.flip);
    assert.strictEqual(error._tag, "VcsRepositoryDetectionError");
    assert.include(error.message, "core.worktree");
    assert.include(error.message, yield* fileSystem.realPath(other));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Git outputs CI's Git version cannot produce with a real repository.
const makeStubbedDriver = Effect.fn("test.makeStubbedDriver")(function* (output: {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}) {
  const process = yield* VcsProcess.make.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () =>
        Effect.succeed({
          ...output,
          code: ChildProcessSpawner.ExitCode(output.code),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    }),
  );
  return yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, process),
  );
});

it.effect("GitVcsDriver reports no repository when old Git answers false before failing", () =>
  Effect.gen(function* () {
    // Git before 2.38 ignores safe.bareRepository, so a bare repo prints "false" and exits 128.
    const driver = yield* makeStubbedDriver({
      code: 128,
      stdout: "false\n",
      stderr: "fatal: this operation must be run in a work tree\n",
    });

    assert.equal(yield* driver.detectRepository(globalThis.process.cwd()), null);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("GitVcsDriver fails a checkpoint ref lookup when git cannot read its object", () =>
  Effect.gen(function* () {
    const driver = yield* makeStubbedDriver({
      code: 1,
      stdout: "",
      stderr: "error: unable to open loose object 0733271782d6: Permission denied\n",
    });
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unreadable/0");

    const exit = yield* Effect.exit(
      driver.checkpoints.hasCheckpointRef({ cwd: globalThis.process.cwd(), checkpointRef }),
    );
    assert.isTrue(Exit.isFailure(exit), "an unreadable checkpoint object is not an absent ref");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("GitVcsDriver reads an absent checkpoint ref as absent despite a Git warning", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-warning-" });
    yield* runGit(cwd, ["init"]);
    // Valid legacy config that makes every Git command print a deprecation warning.
    yield* runGit(cwd, ["config", "core.fsyncObjectFiles", "true"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/absent/0");

    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);
