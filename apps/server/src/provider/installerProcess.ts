// @effect-diagnostics nodeBuiltinImport:off - Effect's spawner cannot hand a child an open file, and an installer must outlive this server's pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  quoteWindowsArgument,
  startWindowsHiddenProcess,
  type WindowsHiddenProcess,
} from "../process/windowsHiddenProcess.ts";

const OUTPUT_POLL_INTERVAL = "250 millis";
const OUTPUT_READ_BYTES = 65_536;
const EXIT_POLL_INTERVAL = "100 millis";
const DIRECTORY_PREFIX = "t3-provider-update-";
// A new directory stays empty until its installer's files are opened, moments later.
const LEFTOVER_DIRECTORY_MIN_AGE_MS = 60_000;

export class InstallerProcessError extends Schema.TaggedError<InstallerProcessError>()(
  "InstallerProcessError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface InstallerCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean | string;
  readonly env: NodeJS.ProcessEnv;
}

export interface InstallerProcess {
  readonly pid: number;
  readonly stdout: Stream.Stream<Uint8Array, Error>;
  readonly stderr: Stream.Stream<Uint8Array, Error>;
  readonly exitCode: Effect.Effect<number, Error>;
  /** Ends what an installer that has exited left running in its process group. */
  readonly cleanUp: Effect.Effect<void>;
}

const attempt = <A>(run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new InstallerProcessError({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

const ignoreErrors = (run: () => void) => {
  try {
    run();
  } catch {}
};

/** What was appended to `fd`, ending once the process has exited and the rest is read. */
const follow = (fd: number, exited: Deferred.Deferred<void>) => {
  let position = 0;
  const next = Effect.gen(function* () {
    while (true) {
      // Read first: output written before an exit seen here is in the file.
      const finished = yield* Deferred.isDone(exited);
      const chunk = yield* attempt(() => {
        const buffer = new Uint8Array(OUTPUT_READ_BYTES);
        return buffer.subarray(0, NodeFS.readSync(fd, buffer, 0, buffer.length, position));
      });
      if (chunk.length > 0) {
        position += chunk.length;
        return [chunk, undefined] as const;
      }
      if (finished) return undefined;
      yield* Deferred.await(exited).pipe(Effect.timeoutOption(OUTPUT_POLL_INTERVAL));
    }
  });
  return Stream.unfold(undefined, () => next);
};

/**
 * On Windows an app that quits mid-update can leave its emptied output directory behind. `rmdir`
 * removes only empty directories, so one whose files are still there or in use stays.
 */
const removeLeftoverDirectories = Effect.fnUntraced(function* () {
  const now = yield* Clock.currentTimeMillis;
  const uid = process.getuid?.();
  const root = NodeOS.tmpdir();
  yield* Effect.promise(async () => {
    const names = await NodeFSP.readdir(root).catch(() => []);
    await Promise.all(
      names
        .filter((name) => name.startsWith(DIRECTORY_PREFIX))
        .map(async (name) => {
          const path = NodePath.join(root, name);
          try {
            const stat = await NodeFSP.lstat(path);
            if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) return;
            if (now - stat.mtimeMs < LEFTOVER_DIRECTORY_MIN_AGE_MS) return;
            await NodeFSP.rmdir(path);
          } catch {}
        }),
    );
  });
});

/**
 * Starts an installer that keeps running when this server exits. Its output goes to files, because
 * a pipe loses its reader with the server and the next write would end the installer. The files are
 * unlinked at once and live on through open descriptors, so nothing is left behind either way.
 */
export const spawnInstaller = Effect.fn("installerProcess.spawnInstaller")(function* (
  input: InstallerCommand,
  /** @internal */
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess = NodeChildProcess.spawn,
  /** @internal */
  startHidden: typeof startWindowsHiddenProcess = startWindowsHiddenProcess,
) {
  const platform = yield* HostProcess.Platform;
  yield* removeLeftoverDirectories();
  const directory = yield* Effect.acquireRelease(
    attempt(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), DIRECTORY_PREFIX))),
    // Windows can refuse to remove a file the installer still has open.
    (path) => Effect.sync(() => ignoreErrors(() => NodeFS.rmSync(path, { recursive: true }))),
  );
  const open = (name: string, flags: string) =>
    Effect.acquireRelease(
      attempt(() => NodeFS.openSync(NodePath.join(directory, name), flags, 0o600)),
      (fd) => Effect.sync(() => ignoreErrors(() => NodeFS.closeSync(fd))),
    );
  const exited = yield* Deferred.make<void>();
  const exit = yield* Deferred.make<number, InstallerProcessError>();
  const environment = { ...process.env, ...input.env };
  const startHiddenInstaller = (): WindowsHiddenProcess | undefined => {
    if (platform !== "win32") return undefined;
    try {
      return startHidden({
        ...(input.shell === false
          ? { file: input.command, commandLine: input.args.map(quoteWindowsArgument).join(" ") }
          : {
              file: windowsSystem32Path(environment, "cmd.exe"),
              commandLine: `/d /s /c "${[input.command, ...input.args].join(" ")}"`,
            }),
        env: environment,
        stdout: NodePath.join(directory, "stdout"),
        stderr: NodePath.join(directory, "stderr"),
      });
    } catch {
      // Node's own spawn below then starts it, or says why it cannot start.
      return undefined;
    }
  };
  const spawned = Effect.fnUntraced(function* () {
    const out = yield* open("stdout", "a");
    const err = yield* open("stderr", "a");
    const hidden = yield* Effect.sync(startHiddenInstaller);
    if (hidden !== undefined) return { pid: hidden.pid, poll: hidden.poll };
    const child = yield* attempt(() =>
      spawn(input.command, input.args, {
        // Its own process group. On Windows, a detached child has no console, so each console
        // program it starts would open a visible one.
        detached: platform !== "win32",
        windowsHide: true,
        shell: input.shell,
        env: environment,
        // Nothing answers an update command, so one that reads stdin must see EOF, not wait.
        stdio: ["ignore", out, err],
      }),
    );
    child.once("exit", (code, signal) => {
      Deferred.doneUnsafe(
        exit,
        code === null
          ? Effect.fail(
              new InstallerProcessError({
                message: `Process interrupted due to receipt of signal: '${signal}'`,
              }),
            )
          : Effect.succeed(code),
      );
      Deferred.doneUnsafe(exited, Effect.void);
    });
    return yield* Effect.callback<
      { readonly pid: number; readonly poll?: undefined },
      InstallerProcessError
    >((resume) => {
      child.once("spawn", () => resume(Effect.succeed({ pid: child.pid! })));
      child.once("error", (cause) =>
        resume(Effect.fail(new InstallerProcessError({ message: cause.message, cause }))),
      );
    });
  });
  // The installer has its own copies of the writing descriptors.
  const started = yield* Effect.scoped(spawned());
  const { pid, poll } = started;
  if (poll !== undefined) {
    yield* Effect.gen(function* () {
      let code = yield* attempt(poll);
      while (code === undefined) {
        yield* Effect.sleep(EXIT_POLL_INTERVAL);
        code = yield* attempt(poll);
      }
      return code;
    }).pipe(
      Effect.onExit((result) =>
        Effect.andThen(Deferred.done(exit, result), Deferred.succeed(exited, undefined)),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
  }
  const stdout = yield* open("stdout", "r");
  const stderr = yield* open("stderr", "r");
  yield* Effect.sync(() => {
    ignoreErrors(() => NodeFS.rmSync(directory, { recursive: true }));
    // A virus scan can hold a new file for a moment, and an app that quits runs no finalizer.
    if (platform === "win32")
      NodeFS.rm(directory, { recursive: true, force: true, maxRetries: 10 }, () => {});
  });
  return {
    pid,
    stdout: follow(stdout, exited),
    stderr: follow(stderr, exited),
    exitCode: Deferred.await(exit),
    cleanUp: Effect.sync(() => {
      if (platform !== "win32") ignoreErrors(() => process.kill(-pid, "SIGTERM"));
    }),
  } satisfies InstallerProcess;
});

export const InstallerSpawner = Context.Reference<
  (input: InstallerCommand) => Effect.Effect<InstallerProcess, Error, Scope.Scope>
>("t3/provider/InstallerSpawner", { defaultValue: () => spawnInstaller });
