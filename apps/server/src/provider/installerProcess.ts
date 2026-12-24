// @effect-diagnostics nodeBuiltinImport:off - Effect's spawner cannot hand a child an open file, and an installer must outlive this server's pipes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const OUTPUT_POLL_INTERVAL = "250 millis";
const OUTPUT_READ_BYTES = 65_536;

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
) {
  const platform = yield* HostProcess.Platform;
  const directory = yield* Effect.acquireRelease(
    attempt(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-provider-update-"))),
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
  const spawned = Effect.fnUntraced(function* () {
    const out = yield* open("stdout", "a");
    const err = yield* open("stderr", "a");
    const child = yield* attempt(() =>
      spawn(input.command, input.args, {
        // Its own process group on POSIX. On Windows, libuv ends other children with the server.
        detached: true,
        windowsHide: true,
        shell: input.shell,
        env: { ...process.env, ...input.env },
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
    return yield* Effect.callback<number, InstallerProcessError>((resume) => {
      child.once("spawn", () => resume(Effect.succeed(child.pid!)));
      child.once("error", (cause) =>
        resume(Effect.fail(new InstallerProcessError({ message: cause.message, cause }))),
      );
    });
  });
  // The installer has its own copies of the writing descriptors.
  const pid = yield* Effect.scoped(spawned());
  const stdout = yield* open("stdout", "r");
  const stderr = yield* open("stderr", "r");
  yield* Effect.sync(() => ignoreErrors(() => NodeFS.rmSync(directory, { recursive: true })));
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
