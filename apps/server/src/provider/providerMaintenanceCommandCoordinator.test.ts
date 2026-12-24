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
import {
  fileInstallingMarker,
  machineLockFile,
  makeProviderMaintenanceCommandCoordinator,
  recordInstaller,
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
    const exited = new Promise((resolve) => installer.once("exit", resolve));
    installer.kill("SIGKILL");
    yield* Effect.promise(() => exited);
    assert.strictEqual(yield* update, "ran");
    assert.isFalse(yield* marker.isInstalling(installation));

    // A later process that got the same PID is not the installer.
    const other = yield* nodeProcess;
    const [record] = (yield* files).filter((name) => name.startsWith("installing-"));
    yield* Effect.promise(() =>
      NodeFSP.writeFile(NodePath.join(directory, record!), `${other.pid}\nanother start`),
    );
    assert.strictEqual(
      yield* marker.isInstalling(installation),
      HostProcess.Platform.defaultValue() === "win32",
    );
  }).pipe(Effect.scoped),
);
