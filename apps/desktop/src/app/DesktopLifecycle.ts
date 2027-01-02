import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopState from "./DesktopState.ts";
import type * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

export class DesktopLifecycleRelaunchError extends Schema.TaggedError<DesktopLifecycleRelaunchError>()(
  "DesktopLifecycleRelaunchError",
  {
    reason: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop relaunch failed for reason "${this.reason}".`;
  }
}

export type DesktopLifecycleRuntimeServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronTheme.ElectronTheme;

type DesktopLifecycleRegistrationServices =
  | DesktopLifecycleRuntimeServices
  | ElectronWindow.ElectronWindow;

type InstallState = Pick<
  DesktopUpdates.DesktopUpdates["Service"],
  "isInstallActive" | "installStoppingSinceNanos"
>;

/**
 * @effect-expect-leaking DesktopEnvironment | DesktopShutdown | DesktopState | DesktopWindow | ElectronApp | ElectronTheme | ElectronWindow
 */
export class DesktopLifecycle extends Context.Service<
  DesktopLifecycle,
  {
    readonly relaunch: (
      reason: string,
    ) => Effect.Effect<void, never, DesktopLifecycleRuntimeServices>;
    readonly register: (
      updates: InstallState,
    ) => Effect.Effect<void, never, Scope.Scope | DesktopLifecycleRegistrationServices>;
    readonly takeOverSignals: (
      updates: InstallState,
    ) => Effect.Effect<void, never, DesktopLifecycleRegistrationServices>;
  }
>()("@t3tools/desktop/app/DesktopLifecycle") {}

const { logInfo: logLifecycleInfo, logError: logLifecycleError } =
  makeComponentLogger("desktop-lifecycle");

function addScopedListener<Args extends ReadonlyArray<unknown>>(
  target: unknown,
  eventName: string,
  listener: (...args: Args) => void,
  options: { readonly prepend?: boolean } = {},
): Effect.Effect<void, never, Scope.Scope> {
  const eventTarget = target as {
    on: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    prependListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
    removeListener: (eventName: string, listener: (...args: Array<unknown>) => void) => unknown;
  };
  const untypedListener = listener as unknown as (...args: Array<unknown>) => void;
  return Effect.acquireRelease(
    Effect.sync(() => {
      if (options.prepend) eventTarget.prependListener(eventName, untypedListener);
      else eventTarget.on(eventName, untypedListener);
    }),
    () =>
      Effect.sync(() => {
        eventTarget.removeListener(eventName, untypedListener);
      }),
  ).pipe(Effect.asVoid);
}

const requestDesktopShutdownAndWait = Effect.fn("desktop.lifecycle.requestShutdownAndWait")(
  function* (
    afterBoundsFlush: Effect.Effect<void> = Effect.void,
  ): Effect.fn.Return<void, never, DesktopShutdown.DesktopShutdown | DesktopWindow.DesktopWindow> {
    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    yield* desktopWindow.flushMainWindowBounds;
    yield* afterBoundsFlush;
    yield* shutdown.request;
    yield* shutdown.awaitComplete;
  },
);

interface QuitState {
  phase: "running" | "waiting" | "allowed";
  waitingSinceNanos: bigint;
}

// Longer than a backend's stop budget (SIGTERM, 5s grace, SIGKILL, 1s wait),
// so a double Cmd-Q at the start of a normal quit cannot cut the backend stop
// short and orphan it.
const SHUTDOWN_STALL_THRESHOLD = Duration.seconds(10);

const startWaitingForShutdown = Effect.fn("desktop.lifecycle.startWaitingForShutdown")(function* (
  quit: QuitState,
) {
  quit.phase = "waiting";
  quit.waitingSinceNanos = yield* Clock.monotonicTimeNanos;
});

// While a quit or an update install waits on shutdown, `quitting` makes
// activation open nothing. If that shutdown stalls, a repeated Quit or SIGTERM
// is the user's only way out short of SIGKILL.
const exitIfShutdownStalled = Effect.fn("desktop.lifecycle.exitIfShutdownStalled")(function* (
  waitingSinceNanos: bigint,
  source: string,
) {
  const pendingMs = Number(((yield* Clock.monotonicTimeNanos) - waitingSinceNanos) / 1_000_000n);
  if (pendingMs < Duration.toMillis(SHUTDOWN_STALL_THRESHOLD)) {
    yield* logLifecycleInfo("quit already in progress", { source, pendingMs });
    return;
  }
  yield* logLifecycleError("desktop shutdown stalled; exiting without it", { source, pendingMs });
  const electronApp = yield* ElectronApp.ElectronApp;
  yield* electronApp.exit(0);
});

// A quit while an install still stops the backends would abort it, so it waits out the same
// threshold. Once they have stopped, the installer owns the rest of the quit.
const quitDuringInstall = Effect.fn("desktop.lifecycle.quitDuringInstall")(function* (
  installStoppingSinceNanos: Effect.Effect<Option.Option<bigint>>,
  source: string,
) {
  yield* logLifecycleInfo("quit requested while update install is active", { source });
  const since = yield* installStoppingSinceNanos;
  if (Option.isSome(since)) yield* exitIfShutdownStalled(since.value, source);
});

const destroyWindowsBeforeShutdown = (electronWindow: ElectronWindow.ElectronWindow["Service"]) =>
  electronWindow.destroyAll.pipe(
    Effect.catchCause((cause) =>
      logLifecycleError("failed to destroy windows before shutdown", { cause }),
    ),
  );

function handleBeforeQuit(
  event: Electron.Event,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
  isInstallActive: () => boolean,
  installStoppingSinceNanos: Effect.Effect<Option.Option<bigint>>,
): void {
  if (quit.phase === "allowed") {
    void runEffect(
      Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        yield* Ref.set(state.quitting, true);
        yield* logLifecycleInfo("before-quit received");
      }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
    );
    return;
  }

  event.preventDefault();
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit.waitingSinceNanos, "before-quit"));
    return;
  }
  if (isInstallActive()) {
    void runEffect(quitDuringInstall(installStoppingSinceNanos, "before-quit"));
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      const state = yield* DesktopState.DesktopState;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      yield* startWaitingForShutdown(quit);
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (!wasQuitting) yield* Ref.set(state.quitClosedWindows, true);
      yield* logLifecycleInfo("before-quit received");
      yield* requestDesktopShutdownAndWait(destroyWindowsBeforeShutdown(electronWindow));
    }).pipe(Effect.withSpan("desktop.lifecycle.beforeQuit")),
  ).finally(() => {
    quit.phase = "allowed";
    void runEffect(
      Effect.gen(function* () {
        const electronApp = yield* ElectronApp.ElectronApp;
        yield* electronApp.quit;
      }).pipe(Effect.withSpan("desktop.lifecycle.quitAfterShutdown")),
    );
  });
}

type ProcessSignal = "SIGINT" | "SIGTERM";
type SignalHandler = (signal: ProcessSignal) => void;

function quitFromSignal(
  signal: ProcessSignal,
  runEffect: <A, E>(
    effect: Effect.Effect<A, E, DesktopLifecycleRegistrationServices>,
  ) => Promise<A>,
  quit: QuitState,
  isInstallActive: () => boolean,
  installStoppingSinceNanos: Effect.Effect<Option.Option<bigint>>,
): void {
  if (quit.phase === "waiting") {
    void runEffect(exitIfShutdownStalled(quit.waitingSinceNanos, signal));
    return;
  }
  if (quit.phase === "running" && isInstallActive()) {
    void runEffect(quitDuringInstall(installStoppingSinceNanos, signal));
    return;
  }
  if (quit.phase === "allowed") {
    return;
  }
  void runEffect(
    Effect.gen(function* () {
      yield* Effect.annotateCurrentSpan({ signal });
      const electronApp = yield* ElectronApp.ElectronApp;
      const electronWindow = yield* ElectronWindow.ElectronWindow;
      const state = yield* DesktopState.DesktopState;
      const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
      if (wasQuitting) return;
      yield* startWaitingForShutdown(quit);
      yield* Ref.set(state.quitClosedWindows, true);
      yield* logLifecycleInfo("process signal received", { signal });
      yield* requestDesktopShutdownAndWait(destroyWindowsBeforeShutdown(electronWindow)).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            quit.phase = "allowed";
            yield* electronApp.quit;
          }),
        ),
      );
    }).pipe(Effect.withSpan("desktop.lifecycle.processSignal")),
  );
}

// Linux only: elsewhere hold-to-quit has already hidden the windows, and a failed install would
// leave none visible.
const makeIsInstallActive =
  (
    environment: DesktopEnvironment.DesktopEnvironment["Service"],
    context: Context.Context<DesktopLifecycleRegistrationServices>,
    updates: InstallState,
  ) =>
  () =>
    environment.platform === "linux" && Effect.runSyncWith(context)(updates.isInstallActive);

function reinstallProcessSignalListeners(signal: ProcessSignal): void {
  const listeners = process.rawListeners(signal);
  if (listeners.length === 0) return;
  process.removeAllListeners(signal);
  for (const listener of listeners) {
    process.on(signal, listener as (...args: Array<unknown>) => void);
  }
}

/**
 * NodeRuntime.runMain, except that `takeOverSignals` can redirect later signals from interrupting
 * the main fiber. The listeners stay until that fiber ends, after the backends have stopped.
 */
export function makeRunMain(options?: { readonly exit?: (code: number) => void }) {
  const exitProcess = options?.exit ?? ((code: number) => process.exit(code));
  let signalHandler: SignalHandler | undefined;

  const takeOverSignals = (handler: SignalHandler): void => {
    signalHandler = handler;
  };

  const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
    let receivedSignal = false;
    const onSignal = (signal: ProcessSignal) => {
      if (!receivedSignal && signalHandler !== undefined) {
        signalHandler(signal);
        return;
      }
      receivedSignal = true;
      fiber.interruptUnsafe(fiber.id);
    };
    const onSigint = () => onSignal("SIGINT");
    const onSigterm = () => onSignal("SIGTERM");

    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);

    fiber.addObserver((exit) => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      teardown(exit, (code) => {
        if (receivedSignal || code !== 0) {
          exitProcess(code);
        }
      });
    });
  });

  return { runMain, takeOverSignals } as const;
}

const make = (
  quit: QuitState,
  onSignalTakeover: (handler: SignalHandler) => void,
): DesktopLifecycle["Service"] => ({
  relaunch: Effect.fn("desktop.lifecycle.relaunch")(function* (reason) {
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const state = yield* DesktopState.DesktopState;
    yield* logLifecycleInfo("desktop relaunch requested", { reason });
    yield* Effect.gen(function* () {
      yield* Effect.yieldNow;
      if (quit.phase === "running") yield* startWaitingForShutdown(quit);
      yield* Ref.set(state.quitting, true);
      yield* requestDesktopShutdownAndWait();
      if (environment.isDevelopment) {
        yield* electronApp.exit(75);
        return;
      }
      // Startup already acted on the app link that launched it; passing it on replays it.
      const appLinkPrefix = `${ElectronProtocol.getDesktopScheme(environment.isDevelopment)}:`;
      const args = yield* HostProcess.Arguments;
      yield* electronApp.relaunch({
        execPath: yield* HostProcess.ExecutablePath,
        args: args.slice(1).filter((arg) => !arg.toLowerCase().startsWith(appLinkPrefix)),
      });
      yield* electronApp.exit(0);
    }).pipe(
      Effect.catchCause((cause) => {
        const error = new DesktopLifecycleRelaunchError({ reason, cause });
        return logLifecycleError(error.message, { error });
      }),
      Effect.forkDetach,
      Effect.asVoid,
    );
  }),
  register: Effect.fn("desktop.lifecycle.register")(function* (updates) {
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const state = yield* DesktopState.DesktopState;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const electronApp = yield* ElectronApp.ElectronApp;
    const electronTheme = yield* ElectronTheme.ElectronTheme;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);
    const isInstallActive = makeIsInstallActive(environment, context, updates);
    yield* electronTheme.onUpdated(() => {
      void runEffect(
        desktopWindow.syncAppearance.pipe(Effect.withSpan("desktop.lifecycle.themeUpdated")),
      );
    });
    yield* electronApp.onBeforeQuitForUpdate(() => {
      // Electron's updater owns the remaining quit/install/relaunch sequence.
      // Cancelling the following app "before-quit" event breaks that sequence,
      // most visibly on macOS where the native updater performs the relaunch.
      quit.phase = "allowed";
      // The updater's quit closes the windows too and waits for them. destroyAll
      // ends that wait when a page does not answer.
      void runEffect(
        Ref.set(state.quitting, true).pipe(
          Effect.andThen(electronWindow.destroyAll),
          Effect.andThen(logLifecycleInfo("allowing updater-controlled quit")),
          Effect.catchCause((cause) =>
            logLifecycleError("failed to destroy windows before updater quit", { cause }),
          ),
          Effect.withSpan("desktop.lifecycle.beforeQuitForUpdate"),
        ),
      );
    });
    yield* electronApp.on("before-quit", (event: Electron.Event) => {
      handleBeforeQuit(event, runEffect, quit, isInstallActive, updates.installStoppingSinceNanos);
    });
    yield* electronApp.on("activate", () => {
      void runEffect(
        Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          if (yield* Ref.get(state.quitting)) return;
          yield* desktopWindow.activate;
        }).pipe(Effect.withSpan("desktop.lifecycle.activate")),
      );
    });
    yield* electronApp.on("window-all-closed", () => {
      void runEffect(
        Effect.gen(function* () {
          const app = yield* ElectronApp.ElectronApp;
          const state = yield* DesktopState.DesktopState;
          if (environment.platform !== "darwin" && !(yield* Ref.get(state.quitting))) {
            yield* app.quit;
          }
        }).pipe(Effect.withSpan("desktop.lifecycle.windowAllClosed")),
      );
    });

    // Electron can exit without before-quit, e.g. when the X11/Wayland connection drops.
    // Children (the backend too) get SIGTERM while main still holds an AppImage mount open.
    // Prepended so the record is buffered before the trace sink's own exit flush runs.
    yield* addScopedListener(
      process,
      "exit",
      (exitCode: number) => {
        Effect.runSyncWith(context)(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            // "allowed" without a finished shutdown is the updater's quit; its relaunched app is a child.
            if (quit.phase === "allowed" || (yield* shutdown.isComplete)) return;
            const attributes = { exitCode, quitPhase: quit.phase };
            yield* Effect.gen(function* () {
              yield* logLifecycleError(
                "desktop main process exiting before shutdown completed",
                attributes,
              );
              if (environment.platform !== "linux") return;
              const killed = stopChildProcessesBeforeExit(process.pid);
              yield* Effect.annotateCurrentSpan({ killedChildPids: killed });
            }).pipe(Effect.withSpan("desktop.lifecycle.exit", { attributes }));
          }),
        );
      },
      { prepend: true },
    );

    if (environment.platform !== "win32") {
      // Electron replaces libuv's POSIX signal handlers during startup; re-adding from 0 reclaims them.
      yield* Effect.forkScoped(
        electronApp.whenReady.pipe(
          Effect.andThen(
            Effect.sync(() => {
              reinstallProcessSignalListeners("SIGINT");
              reinstallProcessSignalListeners("SIGTERM");
            }),
          ),
          Effect.ignore,
        ),
        { startImmediately: true },
      );
    }

    // Unscoped: the app scope closes before Electron exits, and every exit path must run this.
    if (environment.platform === "linux" && Option.isSome(environment.appImagePath)) {
      yield* Effect.sync(() => {
        process.once("exit", () => stopZygotesBeforeExit(process.pid));
      });
    }
  }),
  takeOverSignals: Effect.fn("desktop.lifecycle.takeOverSignals")(function* (updates) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform === "win32") return;
    const context = yield* Effect.context<DesktopLifecycleRegistrationServices>();
    const runEffect = Effect.runPromiseWith(context);
    const isInstallActive = makeIsInstallActive(environment, context, updates);
    onSignalTakeover((signal) =>
      quitFromSignal(signal, runEffect, quit, isInstallActive, updates.installStoppingSinceNanos),
    );
  }),
});

export const layer = (onSignalTakeover: (handler: SignalHandler) => void) =>
  Layer.sync(DesktopLifecycle, () =>
    make({ phase: "running", waitingSinceNanos: 0n }, onSignalTakeover),
  );
