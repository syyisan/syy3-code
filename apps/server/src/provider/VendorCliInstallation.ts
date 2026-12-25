import {
  ProviderDriverKind,
  type ProviderInstallState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
import {
  type VendorCliInstallDriver,
  vendorCliBinary,
  vendorCliInstallCommand,
} from "@t3tools/shared/vendorCliInstall";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  captureCliOutput,
  logCliFailure,
  makeCliOutputTail,
  withCliFailureReason,
} from "./cliFailure.ts";
import { ProviderInstallationGate, type LocatedInstallation } from "./ProviderInstallationGate.ts";
import { recordInstaller, withMachineLock } from "./providerMaintenanceCommandCoordinator.ts";

export class VendorCliInstallationError extends Schema.TaggedError<VendorCliInstallationError>()(
  "VendorCliInstallationError",
  {
    driver: Schema.String,
    operation: Schema.String,
    detail: Schema.String,
    /** The CLI is there but gave no answer in time, so it may be busy rather than broken. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

/** The CLI a finished install left on PATH. */
export interface VendorCliExecutable {
  readonly executablePath: string;
  readonly version: string | null;
}

/** Another installer that takes over when the vendor script fails, as Antigravity's managed runtime does. */
export interface VendorCliFallback {
  readonly start: Effect.Effect<ProviderInstallState, { readonly detail: string }>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly cancel: (operationId: string) => Effect.Effect<unknown, { readonly detail: string }>;
}

export interface VendorCliInstallInput {
  /** The instance that asked. An update of its CLI finishes before the script runs. */
  readonly instanceId: ProviderInstanceId;
  readonly driver: VendorCliInstallDriver;
  /** The provider instance's environment, with the vendor install folders on PATH. */
  readonly env: NodeJS.ProcessEnv;
  /** Finds a usable CLI, or fails. It runs before the script too, so a usable CLI is never reinstalled. */
  readonly verify?: Effect.Effect<VendorCliExecutable, VendorCliInstallationError>;
  readonly fallback?: VendorCliFallback;
}

export class VendorCliInstallation extends Context.Service<
  VendorCliInstallation,
  {
    readonly start: (
      input: VendorCliInstallInput,
    ) => Effect.Effect<ProviderInstallState, VendorCliInstallationError>;
    readonly cancel: (
      driver: VendorCliInstallDriver,
      operationId: string,
    ) => Effect.Effect<ProviderInstallState, VendorCliInstallationError>;
    readonly state: (driver: VendorCliInstallDriver) => Effect.Effect<ProviderInstallState>;
    readonly changes: (driver: VendorCliInstallDriver) => Stream.Stream<ProviderInstallState>;
  }
>()("t3/provider/VendorCliInstallation") {}

const DISPLAY_NAMES: Record<VendorCliInstallDriver, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};
const SCRIPT_TIMEOUT = "15 minutes";
const OUTPUT_DRAIN_TIMEOUT = "1 second";
const VERSION_TIMEOUT = "30 seconds";
const DRAIN_TIMEOUT = "5 seconds";
const VERSION_PATTERN = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/u;

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";
// The fallback fields a client acts on; a change to any of them makes a finished operation stale.
const FALLBACK_SHOWN_FIELDS = [
  "operationId",
  "phase",
  "version",
  "installedVersion",
  "canRemove",
] as const;
const sameEnvironment = (left: NodeJS.ProcessEnv, right: NodeJS.ProcessEnv) => {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
};

export interface VendorCliInstallationOptions {
  /** Where installs lock out other servers' updates. Tests keep theirs apart from real servers. */
  readonly lockDirectory?: string;
  readonly versionTimeout?: Duration.Input;
  /** The program that runs a vendor command. Tests replace it; the server runs the vendor's script. */
  readonly scriptCommand?: (
    driver: VendorCliInstallDriver,
    platform: NodeJS.Platform,
  ) => { readonly command: string; readonly args: ReadonlyArray<string> };
}

function defaultScriptCommand(driver: VendorCliInstallDriver, platform: NodeJS.Platform) {
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        vendorCliInstallCommand(driver, "windows"),
      ],
    };
  }
  return {
    command: "/bin/sh",
    args: ["-c", vendorCliInstallCommand(driver, platform === "darwin" ? "darwin" : "linux")],
  };
}

export const make = Effect.fn("VendorCliInstallation.make")(function* (
  options: VendorCliInstallationOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const platform = yield* HostProcess.Platform;
  const home = yield* HostProcess.HomeDirectory;
  const serviceScope = yield* Effect.scope;
  const scriptCommand = options.scriptCommand ?? defaultScriptCommand;
  const installationGate = yield* ProviderInstallationGate;
  const gate = yield* Semaphore.make(1);

  const idle = (driver: VendorCliInstallDriver): ProviderInstallState => ({
    driver: ProviderDriverKind.make(driver),
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
  });
  const states = {
    claudeAgent: yield* SubscriptionRef.make(idle("claudeAgent")),
    codex: yield* SubscriptionRef.make(idle("codex")),
    antigravity: yield* SubscriptionRef.make(idle("antigravity")),
  } satisfies Record<VendorCliInstallDriver, SubscriptionRef.SubscriptionRef<ProviderInstallState>>;
  // The one install running per driver. While it runs, its operation is the driver's state.
  const running = new Map<
    VendorCliInstallDriver,
    { operationId: string; env: NodeJS.ProcessEnv; fiber: Fiber.Fiber<void> }
  >();
  // Watches the fallback after an operation that had one, so a later change to it supersedes the result.
  const followers = new Map<VendorCliInstallDriver, Fiber.Fiber<void>>();

  const failure = (
    driver: VendorCliInstallDriver,
    operation: string,
    detail: string,
    cause?: unknown,
  ) =>
    new VendorCliInstallationError({
      driver,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  /** Default check: the CLI resolves by name on the instance's PATH and prints a version. */
  const probeBinary = Effect.fn("VendorCliInstallation.probeBinary")(function* (
    driver: VendorCliInstallDriver,
    env: NodeJS.ProcessEnv,
  ) {
    const name = DISPLAY_NAMES[driver];
    const missing = () =>
      failure(
        driver,
        "verify",
        `The ${name} installer finished, but ${APP_NAME} cannot find the CLI.`,
      );
    const executablePath = yield* resolveCommandPath(vendorCliBinary(driver), { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (executablePath === null) return yield* missing();
    const spawn = yield* resolveSpawnCommand(executablePath, ["--version"], { env });
    const output = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(spawn.command, spawn.args, {
          env,
          extendEnv: false,
          shell: spawn.shell,
          stdin: "ignore",
          cwd: home,
          forceKillAfter: "2 seconds",
        }),
      );
      const [text, exitCode] = yield* Effect.all(
        [collectUint8StreamText({ stream: child.all, maxBytes: 4_096 }), child.exitCode],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) === 0) return text.text;
      yield* logCliFailure("The installed CLI did not start.", {
        output: text.text,
        env,
        annotations: { driver, exitCode: Number(exitCode) },
      });
      return null;
    }).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => null),
      Effect.timeoutOption(options.versionTimeout ?? VERSION_TIMEOUT),
    );
    if (Option.isNone(output)) {
      return yield* new VendorCliInstallationError({
        driver,
        operation: "verify",
        detail: `The ${name} CLI is installed but did not respond. Try again in a moment.`,
        unresponsive: true,
      });
    }
    if (output.value === null) {
      return yield* failure(driver, "verify", `The ${name} CLI was installed but does not start.`);
    }
    return {
      executablePath,
      version: VERSION_PATTERN.exec(output.value)?.[0] ?? null,
    } satisfies VendorCliExecutable;
  });

  /**
   * Runs the vendor script to the end. Install status reaches every subscriber, so it never carries
   * script text: a failure logs the end of the output and only names a known reason.
   */
  const runScript = Effect.fn("VendorCliInstallation.runScript")(function* (
    driver: VendorCliInstallDriver,
    env: NodeJS.ProcessEnv,
    installation: LocatedInstallation,
  ) {
    const script = scriptCommand(driver, platform);
    const output = makeCliOutputTail();
    const logFailure = (annotations: Readonly<Record<string, unknown>>) =>
      logCliFailure("A CLI installer failed.", {
        output: output.read(),
        env,
        annotations: { driver, ...annotations },
      });
    yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(script.command, script.args, {
          env,
          extendEnv: false,
          // No TTY and no input: a script that asks a question reads end-of-file and stops.
          stdin: "ignore",
          cwd: home,
          // Closing the scope (cancel, timeout, shutdown) stops the script's whole process group.
          forceKillAfter: "5 seconds",
        }),
      );
      yield* recordInstaller({
        pid: child.pid,
        lockKey: installation.location,
        installation,
        ...(options.lockDirectory ? { directory: options.lockDirectory } : {}),
      });
      const reading = yield* captureCliOutput(child.all, output).pipe(Effect.forkScoped);
      const exitCode = Number(yield* child.exitCode);
      if (exitCode === 0) return;
      // A process the script left behind can hold the pipe open.
      yield* Fiber.await(reading).pipe(Effect.timeoutOption(OUTPUT_DRAIN_TIMEOUT));
      yield* logFailure({ exitCode });
      return yield* failure(
        driver,
        "install",
        withCliFailureReason(
          `The ${DISPLAY_NAMES[driver]} installer failed (exit code ${exitCode}).`,
          output.read(),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: SCRIPT_TIMEOUT,
        orElse: () =>
          logFailure({ timedOut: true }).pipe(
            Effect.andThen(
              Effect.fail(
                failure(
                  driver,
                  "install",
                  withCliFailureReason(
                    `The ${DISPLAY_NAMES[driver]} installer took too long and was stopped.`,
                    output.read(),
                  ),
                ),
              ),
            ),
          ),
      }),
      Effect.mapError((cause) =>
        cause._tag === "VendorCliInstallationError"
          ? cause
          : failure(
              driver,
              "install",
              `Could not run the ${DISPLAY_NAMES[driver]} installer.`,
              cause,
            ),
      ),
    );
  });

  const start = Effect.fn("VendorCliInstallation.start")(function* (input: VendorCliInstallInput) {
    const { driver } = input;
    const state = states[driver];
    const name = DISPLAY_NAMES[driver];
    const verify = input.verify ?? probeBinary(driver, input.env);
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const active = running.get(driver);
        const current = yield* SubscriptionRef.get(state);
        // A published result frees the driver; the old fiber only has bookkeeping left.
        if (active !== undefined && !isTerminal(current)) {
          // Each environment verifies on its own PATH, so another one cannot share this result.
          if (!sameEnvironment(active.env, input.env)) {
            return yield* failure(
              driver,
              "install",
              `Another ${name} install is running on this computer. Try again when it finishes.`,
            );
          }
          return current;
        }
        const operationId = yield* random.uuidV4();
        const update = (patch: Partial<ProviderInstallState>) =>
          SubscriptionRef.update(state, (value) =>
            value.operationId === operationId ? { ...value, ...patch } : value,
          );
        // The fallback state this operation's result covers; any later change to it makes the
        // result stale. Read before each terminal state is published, so no change is missed.
        let fallbackSeen: ProviderInstallState | undefined;
        const settle = Effect.fnUntraced(function* (patch: Partial<ProviderInstallState>) {
          if (input.fallback) fallbackSeen = yield* input.fallback.state;
          yield* update(patch);
        });
        const succeed = (executable: VendorCliExecutable) =>
          settle({
            phase: "succeeded",
            source: "local",
            executablePath: executable.executablePath,
            installedVersion: executable.version,
            version: executable.version,
            message: null,
          });
        const next: ProviderInstallState = {
          ...idle(driver),
          operationId,
          phase: "verifying",
          message: `Checking for ${name}.`,
        };
        const stale = followers.get(driver);
        followers.delete(driver);
        if (stale !== undefined) yield* Fiber.interrupt(stale);
        yield* SubscriptionRef.set(state, next);

        // Mirrors the fallback's own operation into this one, so clients follow one operation id.
        const runFallback = Effect.fnUntraced(function* (fallback: VendorCliFallback) {
          const mirror = (value: ProviderInstallState) => {
            fallbackSeen = value;
            return update({
              phase: value.phase,
              downloadedBytes: value.downloadedBytes,
              totalBytes: value.totalBytes,
              version: value.version,
              installedVersion: value.installedVersion,
              executablePath: value.executablePath ?? null,
              source: value.source ?? null,
              canRemove: value.canRemove,
              message: value.message,
            });
          };
          // Once the fallback has an operation, a cancel of this one always cancels it too.
          yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              // Uninterruptible: the fallback forks its work before it returns the id cancel needs.
              const started = yield* fallback.start.pipe(
                Effect.mapError((error) => failure(driver, "install", error.detail)),
              );
              const fallbackId = started.operationId;
              yield* mirror(started);
              if (fallbackId === null || isTerminal(started)) return;
              yield* restore(
                fallback.changes.pipe(
                  Stream.filter((value) => value.operationId === fallbackId),
                  Stream.takeUntil(isTerminal),
                  Stream.runForEach(mirror),
                ),
              ).pipe(Effect.onInterrupt(() => fallback.cancel(fallbackId).pipe(Effect.ignore)));
            }),
          );
        });

        // Once the fallback state changes (a new operation, a remove, an update check), this
        // result is stale; going idle shows the fallback's own state again.
        const followFallback = Effect.fnUntraced(function* (
          fallback: VendorCliFallback,
          seen: ProviderInstallState,
        ) {
          yield* fallback.changes.pipe(
            Stream.filter((value) => FALLBACK_SHOWN_FIELDS.some((key) => value[key] !== seen[key])),
            Stream.runHead,
          );
          yield* SubscriptionRef.update(state, (value) =>
            value.operationId === operationId ? idle(driver) : value,
          );
        });

        const findExisting = verify.pipe(
          Effect.asSome,
          Effect.catchIf(
            (error) => !error.unresponsive,
            () => Effect.succeedNone,
          ),
        );
        // The lock key and location a native update of this driver uses (maintenanceResolver).
        const installation: LocatedInstallation = {
          provider: driver,
          location: `${driver}-native`,
        };
        // Null when an update that ran meanwhile left a usable CLI.
        const install = Effect.gen(function* () {
          (yield* CommandResolutionCache).clear();
          const existing = yield* findExisting;
          if (Option.isSome(existing)) {
            yield* succeed(existing.value);
            return null;
          }
          yield* update({ phase: "downloading", message: `Running the ${name} installer.` });
          return yield* runScript(driver, input.env, installation).pipe(Effect.result);
        });

        const run = Effect.gen(function* () {
          const existing = yield* findExisting;
          if (Option.isSome(existing)) return yield* succeed(existing.value);
          const script = yield* withMachineLock(
            installation.location,
            installationGate.update([input.instanceId], install, installation, {
              drainTimeout: DRAIN_TIMEOUT,
              // Work still running cannot be using a CLI that is missing or does not start.
              onTimeout: install,
            }),
            options.lockDirectory,
          );
          if (script === null) return;
          if (script._tag === "Success") {
            // Lookups remember a missing command for a while; the CLI exists now.
            (yield* CommandResolutionCache).clear();
            yield* update({ phase: "verifying", message: `Checking the new ${name} CLI.` });
            const installed = yield* verify.pipe(Effect.result);
            if (installed._tag === "Success") return yield* succeed(installed.success);
            if (!input.fallback) return yield* installed.failure;
          } else if (!input.fallback) {
            return yield* script.failure;
          }
          yield* Effect.logInfo(
            "Vendor CLI installer did not produce a usable CLI; using fallback.",
            {
              driver,
            },
          );
          yield* runFallback(input.fallback);
        });

        // Uninterruptible outside `run`, so the bookkeeping always finishes.
        const fiber = yield* Effect.forkIn(
          Effect.interruptible(run).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? settle(
                    Cause.hasInterruptsOnly(exit.cause)
                      ? { phase: "cancelled", message: "Installation cancelled." }
                      : {
                          phase: "failed",
                          message: Option.match(Cause.findErrorOption(exit.cause), {
                            onNone: () => `Could not install ${name}.`,
                            onSome: (error) => error.detail,
                          }),
                        },
                  )
                : Effect.void,
            ),
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.gen(function* () {
                const current = yield* SubscriptionRef.get(state);
                if (input.fallback && current.operationId === operationId) {
                  const seen = fallbackSeen ?? (yield* input.fallback.state);
                  const follower = yield* Effect.forkIn(
                    followFallback(input.fallback, seen),
                    serviceScope,
                  );
                  followers.set(driver, follower);
                }
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                if (running.get(driver)?.operationId === operationId) running.delete(driver);
              }),
            ),
          ),
          serviceScope,
          { uninterruptible: true },
        );
        running.set(driver, { operationId, env: input.env, fiber });
        return { ...next, newlyStarted: true };
      }).pipe(Effect.uninterruptible),
    );
  });

  const cancel = Effect.fn("VendorCliInstallation.cancel")(function* (
    driver: VendorCliInstallDriver,
    operationId: string,
  ) {
    const state = states[driver];
    // Only this driver's operations: another driver's id never cancels its install.
    const active = running.get(driver);
    if (active?.operationId === operationId) {
      yield* Fiber.interrupt(active.fiber);
    } else if ((yield* SubscriptionRef.get(state)).operationId !== operationId) {
      return yield* failure(
        driver,
        "cancel",
        "This installation is no longer current. Refresh its status before cancelling.",
      );
    }
    return yield* SubscriptionRef.get(state);
  });

  return VendorCliInstallation.of({
    start,
    cancel,
    state: Effect.fn("VendorCliInstallation.state")(function* (driver) {
      return yield* SubscriptionRef.get(states[driver]);
    }),
    changes: (driver) => SubscriptionRef.changes(states[driver]),
  });
});

export const layer = Layer.effect(VendorCliInstallation, make());
