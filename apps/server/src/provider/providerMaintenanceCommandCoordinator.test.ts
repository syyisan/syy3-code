// @effect-diagnostics nodeBuiltinImport:off - A separate Node process stands in for another server.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import { processStart } from "../process/processStart.ts";
import {
  fileInstallingMarker,
  lockDirectory,
  machineLockFile,
  makeProviderMaintenanceCommandCoordinator,
  recordInstaller,
  runUnlessUpdating,
  sharedLockFile,
  withMachineLock,
} from "./providerMaintenanceCommandCoordinator.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const lockModule = NodeModule.createRequire(import.meta.url).resolve("proper-lockfile");
const probe = (file: string) =>
  Effect.promise(async () => {
    const { stdout } = await execFile(process.execPath, [
      "-e",
      `
    const { lock } = require(process.argv[1]);
    lock(process.argv[2], { realpath: false }).then(async release => {
      await release(); process.stdout.write('acquired');
    }, error => {
      if (error.code === 'ELOCKED') process.stdout.write('blocked');
      else { console.error(error); process.exitCode = 1; }
    });
  `,
      lockModule,
      file,
    ]);
    return stdout;
  });

it.live("holds the update's lock key against other server processes while it runs", () =>
  Effect.gen(function* () {
    const lockKey = `test:${NodeCrypto.randomUUID()}`;
    const coordinator = yield* makeProviderMaintenanceCommandCoordinator({
      makeAlreadyRunningError: () => "already running",
    });
    const duringUpdate = yield* coordinator.withCommandLock({
      targetKey: "instance:test",
      lockKey,
      run: probe(machineLockFile(lockKey)),
    });
    assert.strictEqual(duringUpdate, "blocked");
    assert.strictEqual(yield* probe(machineLockFile(lockKey)), "acquired");
  }),
);

const nodeProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    await new Promise((resolve) => child.once("spawn", resolve));
    return child;
  }),
  (child) => Effect.sync(() => void child.kill("SIGKILL")),
);

it.live("keeps an installation updating while an installer outlives its server", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-installer-lock-"))),
      (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
    );
    const lockKey = `test:${NodeCrypto.randomUUID()}`;
    const installation = { provider: "codex", location: "/opt/codex" };
    const marker = fileInstallingMarker(directory);
    const files = Effect.promise(() => NodeFSP.readdir(directory));
    const installer = yield* nodeProcess;

    // A server that finishes the install itself takes its record away.
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* recordInstaller({ pid: installer.pid!, lockKey, installation, directory });
        assert.lengthOf(yield* files, 2);
      }),
    );
    assert.deepStrictEqual(yield* files, []);

    // One that exits mid-install leaves the record and no lock.
    const abandoned = yield* Scope.make();
    yield* recordInstaller({ pid: installer.pid!, lockKey, installation, directory }).pipe(
      Scope.provide(abandoned),
    );
    assert.isTrue(yield* marker.isInstalling(installation));
    assert.isTrue(yield* marker.isInstalling({ ...installation, location: null }));
    const update = withMachineLock(lockKey, Effect.succeed("ran"), directory);
    assert.isTrue(Option.isNone(yield* update.pipe(Effect.timeoutOption("300 millis"))));
    const check = runUnlessUpdating(lockKey, Effect.void, directory);
    assert.isFalse(yield* check);
    const exited = new Promise((resolve) => installer.once("exit", resolve));
    installer.kill("SIGKILL");
    yield* Effect.promise(() => exited);
    assert.strictEqual(yield* update, "ran");
    assert.isTrue(yield* check);
    assert.isFalse(yield* marker.isInstalling(installation));

    // A later process that got the same PID is not the installer.
    const other = yield* nodeProcess;
    const [record] = (yield* files).filter((name) => name.startsWith("installing-"));
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(directory, record!), `${other.pid}\nanother start`),
    );
    assert.isFalse(yield* marker.isInstalling(installation));

    // Without a start time to compare, a live PID may still be the installer, so it is waited for.
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(directory, record!), `${other.pid}\n`),
    );
    assert.isTrue(yield* marker.isInstalling(installation));
  }).pipe(Effect.scoped),
);

it.live("tells a process from a later one with its PID by when it started", () =>
  Effect.gen(function* () {
    const installer = yield* nodeProcess;
    const pid = installer.pid!;
    const started = yield* Effect.promise(() => processStart(pid));
    assert.isString(started);
    assert.isNotEmpty(started);
    assert.strictEqual(yield* Effect.promise(() => processStart(pid)), started);

    const onWindows = (start: string | null) =>
      Effect.promise(() => processStart(pid, "win32", () => start));
    assert.strictEqual(yield* onWindows("134000000000000000"), "134000000000000000");
    assert.isNull(yield* onWindows(null));
    const exited = new Promise((resolve) => installer.once("exit", resolve));
    installer.kill("SIGKILL");
    yield* Effect.promise(() => exited);
    assert.isUndefined(yield* onWindows("134000000000000000"));
  }).pipe(Effect.scoped),
);

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-update-lock-"))),
  (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
);

it.live("holds an update against another OS user's servers in the folder both replace", () =>
  Effect.gen(function* () {
    // Each user keeps a lock directory of their own, so only the installation is common.
    const mine = yield* temporaryDirectory;
    const theirs = yield* temporaryDirectory;
    const folder = yield* temporaryDirectory;
    const lockKey = "npm-global:/usr/local";
    const other = withMachineLock(lockKey, Effect.succeed("ran"), theirs, folder);
    const whileMineRuns = yield* withMachineLock(
      lockKey,
      other.pipe(Effect.timeoutOption("300 millis")),
      mine,
      folder,
    );
    assert.isTrue(Option.isNone(whileMineRuns));
    assert.strictEqual(yield* other, "ran");
    // A user who may not write there cannot replace the packages, and is not held up.
    const missing = NodePath.join(folder, "missing");
    assert.strictEqual(
      yield* withMachineLock(lockKey, Effect.succeed("ran"), mine, missing),
      "ran",
    );
    assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(folder)), []);

    // Neither may start a session on it, or update it, while the other's installer runs on.
    const installation = {
      provider: "codex",
      location: "/usr/local/bin/codex",
      sharedFolder: folder,
    };
    const seenByOther = fileInstallingMarker(theirs).isInstalling(installation);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* fileInstallingMarker(mine).hold(installation);
        assert.isTrue(yield* seenByOther);
      }),
    );
    assert.isFalse(yield* seenByOther);
    const installer = yield* nodeProcess;
    const outside = NodePath.join(mine, "outside");
    yield* Effect.promise(async () => {
      await NodeFSP.writeFile(outside, "kept");
      if (HostProcess.Platform.defaultValue() === "win32") return;
      await NodeFSP.symlink(outside, `${sharedLockFile(lockKey, folder)}.installer`);
    });
    yield* recordInstaller({
      pid: installer.pid!,
      lockKey,
      installation,
      sharedFolder: folder,
      directory: mine,
    });
    assert.strictEqual(yield* Effect.promise(() => NodeFSP.readFile(outside, "utf8")), "kept");
    assert.isTrue(yield* seenByOther);
    assert.isTrue(Option.isNone(yield* other.pipe(Effect.timeoutOption("300 millis"))));
  }).pipe(Effect.scoped),
);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps locks out of a temporary directory another OS user made",
  () =>
    Effect.gen(function* () {
      const root = yield* temporaryDirectory;
      const uid = process.getuid!();
      const own = () => NodePath.join(root, "own");
      const temporary = NodePath.join(root, "temporary");

      // T3 Code locks in the same place, so this user's own directory there stays in use.
      assert.strictEqual(lockDirectory(temporary, own, uid), temporary);
      yield* Effect.promise(() => NodeFSP.chmod(temporary, 0o777));
      assert.strictEqual(lockDirectory(temporary, own, uid), temporary);
      assert.strictEqual(
        (yield* Effect.promise(() => NodeFSP.stat(temporary))).mode & 0o777,
        0o755,
      );

      assert.strictEqual(lockDirectory(temporary, own, uid + 1), own());
      const link = NodePath.join(root, "link");
      yield* Effect.promise(() => NodeFSP.symlink(temporary, link));
      assert.strictEqual(lockDirectory(link, own, uid), own());
      const dangling = NodePath.join(root, "dangling");
      yield* Effect.promise(() => NodeFSP.symlink(NodePath.join(root, "missing"), dangling));
      assert.strictEqual(lockDirectory(dangling, own, uid), own());
      // Windows and macOS keep a temporary folder per user; only Windows has no user ids.
      assert.strictEqual(lockDirectory(link, own, null), link);
    }).pipe(Effect.scoped),
);
