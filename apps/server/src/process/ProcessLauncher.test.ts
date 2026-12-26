// @effect-diagnostics nodeBuiltinImport:off - Tests stop the launcher helper and watch its commands through FIFOs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodePty from "node-pty";
import { vi } from "vite-plus/test";

import * as ProcessLauncher from "./ProcessLauncher.ts";
import * as SpawnWorker from "./SpawnWorker.ts";

const TIMEOUT = 30_000;
const onLinux = it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux");

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {}
};

/**
 * A FIFO that a command holds open as fd 3. Reading it ends once the command and everything it
 * started have ended, and until then the command's PID cannot have been reused.
 */
const makeHeldFifo = Effect.fn(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = `${yield* fs.makeTempDirectoryScoped()}/${name}`;
  NodeChildProcess.execFileSync("mkfifo", [path]);
  let released = false;
  const content = NodeFS.promises.readFile(path, "utf8").then((text) => {
    released = true;
    return text;
  });
  return {
    path,
    released: Effect.promise(() => content).pipe(Effect.timeout("10 seconds")),
    /** Ends a command that a failed test left running. */
    killOnExit: (target: number) =>
      Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (!released) signal(target, "SIGKILL");
        }),
      ),
  };
});

const spawnReady = Effect.fn(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  script: string,
  options: { readonly fifo: string; readonly detached: boolean },
) {
  const handle = yield* spawner.spawn(
    ChildProcess.make("sh", ["-c", `exec 3>"$FIFO"; ${script}`], {
      detached: options.detached,
      env: { FIFO: options.fifo },
      extendEnv: true,
    }),
  );
  const ready = yield* handle.stdout.pipe(Stream.decodeText(), Stream.runHead);
  expect(ready._tag === "Some" && ready.value).toBe("ready\n");
  return handle;
});

/** Detached, so that a scope that never closes fails its test instead of hanging the run. */
const closeWithin = Effect.fn(function* (scope: Scope.Closeable, limit: Duration.Input) {
  const closing = yield* Effect.forkDetach(Scope.close(scope, Exit.void));
  yield* Fiber.await(closing).pipe(Effect.timeout(limit));
});

const launch = Effect.gen(function* () {
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Effect.ignore(closeWithin(scope, "5 seconds")));
  const context = yield* ProcessLauncher.make("1 second").pipe(Scope.provide(scope));
  const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
  const helper = yield* Context.get(context, ProcessLauncher.ProcessLauncher).currentPid;
  if (helper === undefined) return yield* Effect.die("The launcher helper did not start");
  return { scope, spawner, helper };
});

/** Changes each helper that is started while the scope is open. */
const patchHelpers = (patch: (helper: NodeChildProcess.ChildProcess) => void) => {
  const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
    "node:child_process",
  );
  const spawn = childProcess.spawn;
  return Effect.acquireRelease(
    Effect.sync(() => {
      childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
        const child = spawn(...args);
        if (Array.isArray(args[1]) && args[1].includes("--input-type=module")) patch(child);
        return child;
      }) as typeof spawn;
      NodeModule.syncBuiltinESMExports();
    }),
    () =>
      Effect.sync(() => {
        childProcess.spawn = spawn;
        NodeModule.syncBuiltinESMExports();
      }),
  );
};

describe("ProcessLauncher", () => {
  // The kernel hangs up the server and its helper together, but not a detached command.
  onLinux(
    "ends detached commands when the server's terminal closes",
    () =>
      Effect.gen(function* () {
        const fifo = yield* makeHeldFifo("held");
        const server = `
          import * as NodeServices from "@effect/platform-node/NodeServices";
          import * as Spawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
          import * as Effect from "effect/Effect";
          import * as Layer from "effect/Layer";
          import { ChildProcess, ChildProcessSpawner } from "effect/process";
          const helper = Spawner.layerProxyProcess().pipe(Layer.provide(NodeServices.layer));
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const handle = yield* spawner.spawn(
              ChildProcess.make("sh", ["-c", 'exec 3>"$FIFO"; exec sleep 1000'], {
                detached: true,
                extendEnv: true,
              }),
            );
            console.log("command=" + handle.pid + ";");
            yield* Effect.never;
          }).pipe(Effect.scoped, Effect.provide(helper), Effect.runPromise);
        `;
        const terminal = NodePty.spawn(process.execPath, ["--input-type=module", "-e", server], {
          cwd: `${import.meta.dirname}/../..`,
          env: { ...process.env, NODE_OPTIONS: "", FIFO: fifo.path },
        });
        let ended = false;
        terminal.onExit(() => {
          ended = true;
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (!ended) signal(terminal.pid, "SIGKILL");
          }),
        );
        let output = "";
        const command = yield* Effect.callback<number>((resume) => {
          terminal.onData((data) => {
            output += data;
            const pid = /command=(\d+);/.exec(output)?.[1];
            if (pid !== undefined) resume(Effect.succeed(Number(pid)));
          });
        }).pipe(
          Effect.timeout("15 seconds"),
          Effect.tapError(() => Effect.logError(output)),
        );
        yield* fifo.killOnExit(command);

        // Closes the terminal's master side, as a closed window or a lost SSH session does.
        (terminal as unknown as { destroy(): void }).destroy();

        expect(yield* fifo.released).toBe("");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TIMEOUT,
  );

  onLinux(
    "ends running commands when the helper is killed",
    () =>
      Effect.gen(function* () {
        const { helper, spawner } = yield* launch;
        const groupFifo = yield* makeHeldFifo("group");
        const singleFifo = yield* makeHeldFifo("single");
        const group = yield* spawnReady(spawner, "sleep 1000 & echo ready; wait", {
          fifo: groupFifo.path,
          detached: true,
        });
        yield* groupFifo.killOnExit(-group.pid);
        const single = yield* spawnReady(spawner, "echo ready; exec sleep 1000", {
          fifo: singleFifo.path,
          detached: false,
        });
        yield* singleFifo.killOnExit(single.pid);

        process.kill(helper, "SIGKILL");

        yield* groupFifo.released;
        yield* singleFifo.released;
        expect(Exit.isFailure(yield* Effect.exit(group.exitCode))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TIMEOUT,
  );

  onLinux(
    "closes stdin but spares a process whose start time does not match when the helper is killed",
    () =>
      Effect.gen(function* () {
        yield* patchHelpers((helper) => {
          const emit = helper.emit.bind(helper) as (...args: Array<unknown>) => boolean;
          helper.emit = ((event: string, message: { _tag?: string }, ...rest: Array<unknown>) =>
            emit(
              event,
              event === "message" && message._tag === "Spawned"
                ? { ...message, startTime: "1" }
                : message,
              ...rest,
            )) as typeof helper.emit;
        });
        const { helper, spawner } = yield* launch;
        const fifo = yield* makeHeldFifo("held");
        const command = yield* spawnReady(
          spawner,
          "echo ready; cat >/dev/null; echo survived >&3",
          { fifo: fifo.path, detached: true },
        );
        yield* fifo.killOnExit(-command.pid);

        process.kill(helper, "SIGKILL");

        expect(yield* fifo.released).toBe("survived\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TIMEOUT,
  );

  onLinux(
    "keeps the unread output of a command that ended just before the helper was killed",
    () =>
      Effect.gen(function* () {
        const reaped = yield* Deferred.make<void>();
        yield* patchHelpers((helper) => {
          const emit = helper.emit.bind(helper) as (...args: Array<unknown>) => boolean;
          helper.emit = ((event: string, message: { _tag?: string }, ...rest: Array<unknown>) => {
            if (event !== "message" || message._tag !== "Exit")
              return emit(event, message, ...rest);
            Deferred.doneUnsafe(reaped, Exit.void);
            return true;
          }) as typeof helper.emit;
        });
        const { helper, spawner } = yield* launch;
        const command = yield* spawner.spawn(
          ChildProcess.make("head", ["-c", "180000", "/dev/zero"]),
        );
        yield* Deferred.await(reaped).pipe(Effect.timeout("10 seconds"));

        process.kill(helper, "SIGKILL");
        expect(Exit.isFailure(yield* Effect.exit(command.exitCode))).toBe(true);

        const length = yield* command.stdout.pipe(
          Stream.runFold(
            () => 0,
            (total, chunk) => total + chunk.length,
          ),
          Effect.timeout("10 seconds"),
        );
        expect(length).toBe(180_000);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TIMEOUT,
  );

  for (const { name, launchSpawner } of [
    { name: "helper", launchSpawner: Effect.map(launch, ({ spawner }) => spawner) },
    {
      name: "spawn worker",
      launchSpawner: Layer.build(SpawnWorker.layer).pipe(
        Effect.map((context) => Context.get(context, ChildProcessSpawner.ChildProcessSpawner)),
      ),
    },
  ]) {
    onLinux(
      `closes a command's unread output with its scope, from the ${name}`,
      () =>
        Effect.gen(function* () {
          const spawner = yield* launchSpawner;
          const fifo = yield* makeHeldFifo("held");
          // The writer outlives its shell, blocks once its pipe is full, and ends when the pipe closes.
          const command = ChildProcess.make(
            "sh",
            ["-c", 'exec 3>"$FIFO"; timeout 20 yes & exit 0'],
            { detached: false, env: { FIFO: fifo.path }, extendEnv: true },
          );

          const exitCode = yield* spawner.spawn(command).pipe(
            Effect.flatMap((handle) => handle.exitCode),
            Effect.scoped,
          );

          expect(exitCode).toBe(0);
          expect(yield* fifo.released).toBe("");
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      TIMEOUT,
    );
  }

  for (const { name, readStat } of [
    {
      name: "whose main thread has ended while others run",
      readStat: (stat: string) => {
        const end = stat.lastIndexOf(")") + 2;
        const fields = stat.slice(end).split(" ");
        fields[0] = "Z";
        fields[17] = "2";
        return stat.slice(0, end) + fields.join(" ");
      },
    },
    {
      name: "of another user that /proc hides",
      readStat: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    },
  ]) {
    onLinux(
      `leaves a running command ${name}`,
      () =>
        Effect.gen(function* () {
          const { spawner } = yield* launch;
          const fifo = yield* makeHeldFifo("held");
          const command = yield* spawnReady(
            spawner,
            "echo ready; cat >/dev/null; echo survived >&3",
            { fifo: fifo.path, detached: true },
          );
          yield* fifo.killOnExit(-command.pid);
          const checked = yield* Deferred.make<void>();
          let reads = 0;
          const fs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
          const readFileSync = fs.readFileSync;
          const kill = process.kill.bind(process);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              fs.readFileSync = ((...args: Parameters<typeof readFileSync>) => {
                if (args[0] !== `/proc/${command.pid}/stat`) return readFileSync(...args);
                // The second check, or what it does to the command, reads this again.
                if (++reads === 3) Deferred.doneUnsafe(checked, Exit.void);
                return readStat(String(readFileSync(...args)));
              }) as typeof readFileSync;
              NodeModule.syncBuiltinESMExports();
              vi.spyOn(process, "kill").mockImplementation((pid, name) => {
                if (pid === command.pid && name === 0) {
                  throw Object.assign(new Error("EPERM"), { code: "EPERM" });
                }
                return kill(pid, name);
              });
            }),
            () =>
              Effect.sync(() => {
                fs.readFileSync = readFileSync;
                NodeModule.syncBuiltinESMExports();
                vi.restoreAllMocks();
              }),
          );
          yield* Deferred.await(checked).pipe(Effect.timeout("15 seconds"));

          yield* Stream.run(Stream.empty, command.stdin);
          expect(yield* fifo.released).toBe("survived\n");
          expect(yield* command.exitCode, "its exit was still observed").toBe(0);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      TIMEOUT,
    );
  }

  onLinux(
    "stops the commands of a hung helper, and then the helper",
    () =>
      Effect.gen(function* () {
        const { helper, scope, spawner } = yield* launch;
        const commands = yield* Scope.make();
        for (const name of ["first", "second"]) {
          const fifo = yield* makeHeldFifo(name);
          const command = yield* spawnReady(spawner, "echo ready; exec sleep 1000", {
            fifo: fifo.path,
            detached: true,
          }).pipe(Scope.provide(commands));
          yield* fifo.killOnExit(-command.pid);
        }
        process.kill(helper, "SIGSTOP");
        let stopped = false;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            // Not reaped before its layer closes, so its PID has not been reused.
            if (!stopped) signal(helper, "SIGKILL");
          }),
        );
        const run = spawner.spawn(ChildProcess.make("true", [])).pipe(
          Effect.flatMap((handle) => handle.exitCode),
          Effect.scoped,
        );
        expect(Exit.isFailure(yield* Effect.exit(run)), "the hung helper fails one command").toBe(
          true,
        );
        expect(yield* run).toBe(0);

        yield* closeWithin(commands, "8 seconds");
        yield* closeWithin(scope, "8 seconds");
        stopped = true;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TIMEOUT,
  );

  onLinux(
    "starts commands directly while the helper cannot be replaced",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpdir = yield* fs.makeTempDirectoryScoped();
        vi.stubEnv("TMPDIR", tmpdir);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            vi.unstubAllEnvs();
            vi.useRealTimers();
          }),
        );
        const { helper, spawner } = yield* launch;
        const parentPid = spawner
          .string(ChildProcess.make("sh", ["-c", "echo $PPID"]))
          .pipe(Effect.map((output) => Number(output.trim())));
        expect(yield* parentPid).toBe(helper);

        yield* fs.remove(tmpdir, { recursive: true });
        expect(yield* parentPid).toBe(process.pid);

        yield* fs.makeDirectory(tmpdir);
        expect(yield* parentPid, "no new helper is tried at once").toBe(process.pid);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime("2100-01-01T00:00:00Z");
        expect([helper, process.pid]).not.toContain(yield* parentPid);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    TIMEOUT,
  );
});
