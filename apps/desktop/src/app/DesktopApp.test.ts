import * as NodeSqlite from "node:sqlite";

import type * as Electron from "electron";
import { assert, it } from "@effect/vitest";
import { APP_URL_SCHEME } from "@t3tools/shared/appIdentity";
import { codexAuthHandoffUrl } from "@t3tools/shared/codexAuthHandoff";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

vi.mock("electron", () => ({}));
vi.mock("../ipc/DesktopIpcHandlers.ts", () => ({
  installDesktopIpcHandlers: () => Effect.void,
}));
vi.mock("../updates/DesktopRemoteUpdates.ts", () => ({ listen: Effect.void }));
vi.mock("../backend/DesktopBackendRecoveryProcess.ts", () => ({
  make: () => ({ recover: async () => undefined }),
}));
vi.mock("./DesktopStartupRecovery.ts", () => ({ listen: Effect.void }));
const receiveCodexAuthCallbackMock = vi.fn(
  async (
    _authorizationUrl: string,
    openExternal: (url: string) => Promise<void>,
    buildDeliveryUrl: (callbackUrl: string) => string,
  ) => {
    await openExternal("https://auth.openai.com/api/accounts/authorize");
    buildDeliveryUrl("http://127.0.0.1:1455/auth/callback?code=ok&state=test-state-12345678");
    return undefined;
  },
);
vi.mock("./CodexAuthCallback.ts", () => ({
  CodexAuthCallbackError: class CodexAuthCallbackError extends Error {},
  receiveCodexAuthCallback: (...args: Parameters<typeof receiveCodexAuthCallbackMock>) =>
    receiveCodexAuthCallbackMock(...args),
}));

import * as DesktopApp from "./DesktopApp.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopHomeImport from "./DesktopHomeImport.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxLauncherEntry from "./DesktopLinuxLauncherEntry.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandler.ts";
import * as DesktopPreReadyInstance from "./DesktopPreReadyInstance.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopActiveWork from "../window/DesktopActiveWork.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopTray from "../window/DesktopTray.ts";
import * as DesktopRendererHistory from "../hostMonitor/DesktopRendererHistory.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";

import * as BrowserImport from "../preview/BrowserImport/BrowserImport.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopUninstall from "./DesktopUninstall.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopManagedPolicy from "./DesktopManagedPolicy.ts";
import * as DesktopClockFormat from "./DesktopClockFormat.ts";
import * as DesktopPrimaryPaste from "./DesktopPrimaryPaste.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "../ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopHostMonitor from "../hostMonitor/DesktopHostMonitor.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import * as LoopbackTunnel from "../preview/LoopbackTunnel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as AppleSpeech from "../speech/AppleSpeech.ts";

afterEach(() => {
  receiveCodexAuthCallbackMock.mockClear();
});

interface StubbedDesktop {
  readonly localEnvironmentEnabled: boolean;
  readonly environment: Partial<DesktopEnvironment.DesktopEnvironment["Service"]>;
  readonly fileSystem: Layer.Layer<FileSystem.FileSystem>;
  readonly record: (event: string) => Effect.Effect<void>;
  readonly windowStarted: Deferred.Deferred<void>;
  readonly registerLinuxUrlHandler: Effect.Effect<void>;
  readonly singleInstanceLock?: boolean;
  readonly args?: ReadonlyArray<string>;
  readonly appListeners?: Map<string, (...args: ReadonlyArray<unknown>) => void>;
  readonly receivedWebLinks?: Array<string>;
  readonly onWebLink?: (url: string) => Effect.Effect<void>;
  readonly activatedWindows?: Array<string>;
  readonly onActivate?: () => Effect.Effect<void>;
  readonly navigatedMainUrls?: Array<string>;
  readonly onNavigateMain?: (url: string) => Effect.Effect<void>;
  readonly protocolRegistrations?: Array<string>;
  readonly externalUrls?: Array<string>;
  readonly onExternalUrl?: (url: string) => Effect.Effect<void>;
  readonly onReady?: (quitting: Ref.Ref<boolean>) => Effect.Effect<void>;
  readonly homeImport?: DesktopHomeImport.HomeImportOutcome;
  readonly showMessageBoxes?: Array<unknown>;
  readonly initializeSnapShot?: Effect.Effect<void>;
  readonly backends?: ReadonlyArray<{ readonly stop: () => Effect.Effect<void> }>;
  readonly flushRendererHistory?: Effect.Effect<void>;
  readonly tokenRequested?: Deferred.Deferred<void>;
  readonly activationStarted?: Deferred.Deferred<void>;
  readonly quitClosedWindows?: Ref.Ref<boolean>;
  readonly onRelaunch?: (options: unknown) => Effect.Effect<void>;
  readonly signalsTakenOver?: Deferred.Deferred<void>;
  readonly answerDialog?: (options: Electron.MessageBoxOptions) => number;
}

const runStubbedDesktop = (stub: StubbedDesktop) =>
  Effect.gen(function* () {
    const quitting = yield* Ref.make(false);
    const quitClosedWindows = stub.quitClosedWindows ?? (yield* Ref.make(false));
    const baseLayers = Layer.mergeAll(
      NodeCrypto.layer,
      Path.layer,
      stub.fileSystem,
      Layer.succeed(HostProcess.Arguments, stub.args ?? []),
      Layer.succeed(ElectronApp.ElectronApp, {
        setPath: () => Effect.void,
        requestSingleInstanceLock: Effect.succeed(stub.singleInstanceLock ?? true),
        quit: stub.record("quit"),
        relaunch: (options: unknown) => stub.onRelaunch?.(options) ?? Effect.void,
        setAsDefaultProtocolClient: (scheme: string) =>
          Effect.sync(() => {
            stub.protocolRegistrations?.push(scheme);
            return true;
          }),
        on: (eventName: string, listener: (...args: ReadonlyArray<unknown>) => void) =>
          Effect.sync(() => {
            stub.appListeners?.set(eventName, listener);
          }),
        whenReady: stub
          .record("ready")
          .pipe(Effect.andThen(stub.onReady?.(quitting) ?? Effect.void)),
      } as unknown as ElectronApp.ElectronApp["Service"]),
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        isPackaged: true,
        appDataDirectory: "/isolated/appdata",
        stateDir: "/isolated/userdata",
        configuredBackendPort: Option.some(3773),
        defaultDesktopSettings: { serverExposureMode: "local-only" },
        ...stub.environment,
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
      Layer.succeed(ElectronShell.ElectronShell, {
        openExternal: (url: string) =>
          Effect.sync(() => {
            stub.externalUrls?.push(url);
          }).pipe(Effect.andThen(stub.onExternalUrl?.(url) ?? Effect.void)),
      } as unknown as ElectronShell.ElectronShell["Service"]),
    );

    const runApp = DesktopApp.program
      .pipe(
        Effect.provideService(DesktopAppIdentity.DesktopAppIdentity, {
          resolveUserDataPath: Effect.succeed("/isolated/userdata"),
          configure: stub.record("identity"),
        } as DesktopAppIdentity.DesktopAppIdentity["Service"]),
        Effect.provideService(ElectronDialog.ElectronDialog, {
          showErrorBox: () => Effect.die("unexpected fatal startup error"),
          showMessageBox: (options: Electron.MessageBoxOptions) =>
            Effect.sync(() => {
              stub.showMessageBoxes?.push(options);
              return { response: stub.answerDialog?.(options) ?? 0, checkboxChecked: false };
            }),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
        Effect.provideService(DesktopPreReadyPlatform.DesktopPreReadyElectronOptions, {
          linux: null,
          linuxPasswordStoreCommandLine: "basic",
        }),
        Effect.provideService(DesktopShellEnvironment.DesktopShellEnvironment, {
          installIntoProcess: Effect.succeed(true),
          awaitDiscovery: Effect.succeed(true),
          awaitUserShellDiscovery: Effect.succeed(true),
          discoveryFinished: Effect.succeed(true),
          updates: Stream.empty,
        }),
        Effect.provide(
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            localEnvironmentEnabled: stub.localEnvironmentEnabled,
          }),
        ),
        Effect.provideService(DesktopLifecycle.DesktopLifecycle, {
          register: () => Effect.void,
          relaunch: () => Effect.void,
          takeOverSignals: () =>
            stub.signalsTakenOver
              ? Deferred.succeed(stub.signalsTakenOver, undefined).pipe(Effect.asVoid)
              : Effect.void,
        }),
        Effect.provideService(ElectronSafeStorage.ElectronSafeStorage, {
          selectedStorageBackend: Effect.succeedNone,
        } as unknown as ElectronSafeStorage.ElectronSafeStorage["Service"]),
        Effect.provideService(PreviewPasskeys.PreviewPasskeys, {
          configure: Effect.void,
        } as PreviewPasskeys.PreviewPasskeys["Service"]),
        Effect.provideService(DesktopApplicationMenu.DesktopApplicationMenu, {
          applySavedLanguage: Effect.void,
          configure: stub.record("menu"),
        }),
        Effect.provideService(DesktopUpdates.DesktopUpdates, {
          configure: Effect.void,
        } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
        Effect.provideService(DesktopLinuxUrlHandler.DesktopLinuxUrlHandler, {
          register: stub.registerLinuxUrlHandler,
        }),
      )
      .pipe(
        Effect.provideService(ElectronProtocol.ElectronProtocol, {
          registerDesktopProtocol: () => Effect.void,
        } as unknown as ElectronProtocol.ElectronProtocol["Service"]),
        Effect.provideService(DesktopLegacyLocalStorage.DesktopLegacyLocalStorage, {
          load: () => Effect.void,
        } as unknown as DesktopLegacyLocalStorage.DesktopLegacyLocalStorage["Service"]),
        Effect.provideService(DesktopSnapShot.DesktopSnapShot, {
          initialize: stub.initializeSnapShot ?? Effect.void,
        } as DesktopSnapShot.DesktopSnapShot["Service"]),
        Effect.provideService(DesktopTray.DesktopTray, {
          initialize: stub.record("tray"),
          configure: () => Effect.void,
        }),
        Effect.provideService(DesktopState.DesktopState, {
          quitting,
          quitClosedWindows,
        } as DesktopState.DesktopState["Service"]),
        Effect.provide(DesktopActiveWork.layerTest()),
        Effect.provideService(DesktopWindow.DesktopWindow, {
          activate: Effect.sync(() => {
            stub.activatedWindows?.push("activate");
          }).pipe(Effect.andThen(stub.onActivate?.() ?? Effect.void)),
          navigateMain: (url: string) =>
            Effect.sync(() => {
              stub.navigatedMainUrls?.push(url);
            }).pipe(Effect.andThen(stub.onNavigateMain?.(url) ?? Effect.void)),
          ensureMain: stub
            .record("window")
            .pipe(Effect.andThen(Deferred.succeed(stub.windowStarted, undefined))),
          createMainIfBackendReady: stub
            .record("window")
            .pipe(Effect.andThen(Deferred.succeed(stub.windowStarted, undefined))),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
        Effect.provideService(DesktopBackendPool.DesktopBackendPool, {
          primary: Effect.succeed({
            start: stub.record("backend"),
            currentConfig: Effect.succeedSome({ preflightFailure: Option.none() }),
          }),
          list: Effect.succeed(stub.backends ?? []),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        Effect.provideService(DesktopServerExposure.DesktopServerExposure, {
          configureFromSettings: () => Effect.succeed({ mode: "local-only" }),
          backendConfig: Effect.succeed({ httpBaseUrl: new URL("http://127.0.0.1:3773") }),
          disableRetiredTailscaleServe: stub.record("serve-retired"),
        } as unknown as DesktopServerExposure.DesktopServerExposure["Service"]),
        Effect.provideService(DesktopWslBackend.DesktopWslBackend, {
          reconcile: Effect.void,
        } as DesktopWslBackend.DesktopWslBackend["Service"]),
        Effect.provideService(DesktopAppActivation.DesktopAppActivation, {
          start: stub.activationStarted
            ? Deferred.succeed(stub.activationStarted, undefined)
            : Effect.void,
        } as unknown as DesktopAppActivation.DesktopAppActivation["Service"]),
        Effect.provideService(DesktopRendererHistory.DesktopRendererHistory, {
          shutdown: stub.flushRendererHistory ?? Effect.void,
        } as DesktopRendererHistory.DesktopRendererHistory["Service"]),
      );
    return yield* runApp.pipe(
      Effect.provide(
        Layer.mergeAll(
          DesktopPreReadyInstance.layer.pipe(Layer.provideMerge(baseLayers)),
          Layer.mock(DesktopCustomFrontend.DesktopCustomFrontend, {
            current: () => undefined,
            start: Effect.void,
          }),
          Layer.mock(BrowserImport.BrowserImport, {}),
          Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {}),
          Layer.mock(DesktopBackendConfiguration.DesktopBackendConfiguration, {}),
          Layer.mock(DesktopCliCommand.DesktopCliCommand, {}),
          Layer.mock(DesktopLinuxLauncherEntry.DesktopLinuxLauncherEntry, { refresh: Effect.void }),
          Layer.mock(DesktopClientSettings.DesktopClientSettings, {}),
          Layer.mock(DesktopConnectionCatalogStore.DesktopConnectionCatalogStore, {}),
          Layer.mock(DesktopIpc.DesktopIpc, {}),
          Layer.mock(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
            getBearerToken: stub
              .record("token")
              .pipe(
                Effect.andThen(
                  stub.tokenRequested
                    ? Deferred.succeed(stub.tokenRequested, undefined)
                    : Effect.void,
                ),
                Effect.as("token"),
              ),
          }),
          Layer.mock(DesktopManagedPolicy.DesktopManagedPolicy, {}),
          Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
          Layer.succeed(DesktopClockFormat.DesktopClockFormat, { hourCycle: undefined }),
          Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {}),
          Layer.mock(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, {}),
          Layer.mock(DesktopHostMonitor.DesktopHostMonitor, {}),
          Layer.mock(DesktopWebLinks.DesktopWebLinks, {
            receive: (url: string) =>
              Effect.sync(() => {
                stub.receivedWebLinks?.push(url);
              }).pipe(Effect.andThen(stub.onWebLink?.(url) ?? Effect.void)),
          }),
          Layer.mock(DesktopWslEnvironment.DesktopWslEnvironment, {}),
          Layer.mock(ElectronMenu.ElectronMenu, {}),
          Layer.mock(ElectronTheme.ElectronTheme, {}),
          Layer.mock(ElectronWindow.ElectronWindow, {}),
          Layer.mock(MacPermissions.MacPermissions, {}),
          Layer.mock(AppleSpeech.AppleSpeech, {}),
          Layer.mock(LoopbackTunnel.LoopbackTunnel, {}),
          Layer.mock(DesktopUninstall.DesktopUninstall, {}),
          Layer.mock(PreviewManager.PreviewManager, {
            isBrowserPartition: () => {
              throw new Error("unexpected browser partition lookup");
            },
          }),
          Layer.mock(NetService.NetService, {}),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected HTTP request")),
          ),
          ...(stub.homeImport === undefined
            ? []
            : [Layer.succeed(DesktopHomeImport.DesktopHomeImport, stub.homeImport)]),
        ),
      ),
      Effect.forkScoped,
    );
  });

it.effect.each([false, true])(
  "stops backends together before flushing history and cancels Linux registration, stop defect=%s",
  (stopDefect) =>
    Effect.gen(function* () {
      const registrationStarted = yield* Deferred.make<void>();
      const releaseRegistration = yield* Deferred.make<void>();
      const releaseSnapShot = yield* Deferred.make<void>();
      const registrationStopped = yield* Deferred.make<void>();
      const windowStarted = yield* Deferred.make<void>();
      const firstStopStarted = yield* Deferred.make<void>();
      const secondStopStarted = yield* Deferred.make<void>();
      const releaseStops = yield* Deferred.make<void>();
      const historyStarted = yield* Deferred.make<void>();
      const releaseHistory = yield* Deferred.make<void>();
      const tokenRequested = yield* Deferred.make<void>();
      const signalsTakenOver = yield* Deferred.make<void>();
      const events: string[] = [];
      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: true,
        environment: {},
        fileSystem: FileSystem.layerNoop({}),
        record: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        windowStarted,
        tokenRequested,
        signalsTakenOver,
        initializeSnapShot: Deferred.await(releaseSnapShot),
        registerLinuxUrlHandler: Deferred.succeed(registrationStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRegistration)),
          Effect.ensuring(Deferred.succeed(registrationStopped, undefined)),
        ),
        backends: [
          {
            stop: () =>
              Deferred.succeed(firstStopStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStops)),
                Effect.andThen(stopDefect ? Effect.die("stop defect") : Effect.void),
              ),
          },
          {
            stop: () =>
              Deferred.succeed(secondStopStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStops)),
              ),
          },
        ],
        flushRendererHistory: Deferred.succeed(historyStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseHistory)),
          Effect.asVoid,
        ),
      });
      yield* Deferred.await(registrationStarted);
      // Window creation must not wait on capture shortcut registration.
      yield* Deferred.await(windowStarted);
      // Signal takeover waits until startup finishes so a blocked boot can still be interrupted.
      assert.isFalse(yield* Deferred.isDone(signalsTakenOver));
      yield* Deferred.succeed(releaseSnapShot, undefined);
      yield* Deferred.await(tokenRequested);
      yield* Deferred.await(signalsTakenOver);
      // The backend spawns before menus, and its token is minted without waiting for the renderer.
      assert.deepEqual(
        events.filter((event) => event !== "token"),
        ["identity", "ready", "identity", "backend", "menu", "tray", "window"],
      );
      assert.isAbove(events.indexOf("token"), events.indexOf("backend"));
      assert.isFalse(yield* Deferred.isDone(registrationStopped));
      const shutdown = yield* DesktopShutdown.DesktopShutdown;
      yield* shutdown.request;
      yield* Deferred.await(firstStopStarted);
      yield* Deferred.await(secondStopStarted);
      assert.isFalse(yield* Deferred.isDone(historyStarted));
      // A backend still running would publish the Serve route again.
      assert.notInclude(events, "serve-retired");
      assert.isFalse(yield* shutdown.isComplete);
      yield* Deferred.succeed(releaseStops, undefined);
      yield* Deferred.await(historyStarted);
      assert.include(events, "serve-retired");
      assert.isFalse(yield* shutdown.isComplete);
      yield* Deferred.succeed(releaseHistory, undefined);
      const result = yield* Fiber.await(app);
      assert.equal(Exit.isFailure(result), stopDefect);
      assert.isTrue(yield* shutdown.isComplete);
      assert.isTrue(yield* Deferred.isDone(registrationStopped));
    }).pipe(Effect.provide(DesktopShutdown.layer)),
);

it.effect(
  "points a stale t3 launcher at the updated AppImage and accepts t3 <dir> with Local environment off",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-app-" });
      const launcher = DesktopCliShim.launcherPath({
        path,
        baseDir,
        platform: "linux",
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const removedAppImage = path.join(baseDir, "T3-Code-0.1.6-x86_64.AppImage");
      const updatedAppImage = path.join(baseDir, "T3-Code-0.1.7-x86_64.AppImage");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(
        launcher,
        DesktopCliShim.renderCliShim({
          target: { kind: "appimage", appImage: removedAppImage, executableName: "t3code" },
          shimPath: launcher,
          t3Home: baseDir,
        }),
      );
      yield* fs.writeFileString(updatedAppImage, "", { mode: 0o755 });
      const windowStarted = yield* Deferred.make<void>();
      const activationStarted = yield* Deferred.make<void>();

      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: false,
        activationStarted,
        environment: {
          path,
          baseDir,
          serverRoot: path.join(baseDir, "resources", "app.asar"),
          appImagePath: Option.some(updatedAppImage),
        },
        fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
        record: () => Effect.void,
        windowStarted,
        registerLinuxUrlHandler: Effect.void,
      });
      yield* Deferred.await(windowStarted);
      yield* (yield* DesktopShutdown.DesktopShutdown).request;
      yield* Fiber.join(app);

      const content = yield* fs.readFileString(launcher);
      assert.include(
        content,
        `app='${updatedAppImage}'`,
        "startup left the t3 launcher pointing at the removed AppImage",
      );
      assert.isTrue(
        yield* Deferred.isDone(activationStarted),
        "startup left the t3 <dir> control socket closed",
      );
    }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);

it.effect(
  "quits and interrupts before runtime startup when another instance owns the profile lock",
  () =>
    Effect.gen(function* () {
      const windowStarted = yield* Deferred.make<void>();
      const events: string[] = [];
      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: true,
        singleInstanceLock: false,
        environment: { platform: "win32" },
        fileSystem: FileSystem.layerNoop({ exists: () => Effect.succeed(false) }),
        record: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        windowStarted,
        registerLinuxUrlHandler: Effect.void,
      });
      const exit = yield* Fiber.await(app);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.deepEqual(events, ["quit"]);
      assert.isFalse(yield* Deferred.isDone(windowStarted));
    }).pipe(Effect.provide(DesktopShutdown.layer)),
);

it.effect(
  "stops at the first handled startup link and forwards Codex auth handoff and auth return without a window",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-auth-app-" });
      const windowStarted = yield* Deferred.make<void>();
      const externalOpened = yield* Deferred.make<void>();
      const returnNavigated = yield* Deferred.make<void>();
      const appListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
      const externalUrls: string[] = [];
      const receivedWebLinks: string[] = [];
      const navigatedMainUrls: string[] = [];
      const activatedWindows: string[] = [];

      const handoffLink = codexAuthHandoffUrl(
        {
          authorizationUrl:
            "https://auth.openai.com/api/accounts/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=test-state-12345678&response_type=code&code_challenge_method=S256&code_challenge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&client_id=oaiapp_test",
          returnUrl: `${APP_URL_SCHEME}://app/settings`,
          environmentId: EnvironmentId.make("env-1"),
          instanceId: ProviderInstanceId.make("inst-1"),
          flowId: "flow-1",
        },
        false,
      );

      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: false,
        args: [
          "syy3code.exe",
          handoffLink,
          `${APP_URL_SCHEME}://new?prompt=should-be-ignored-as-second-arg`,
        ],
        environment: {
          path,
          baseDir,
          serverRoot: path.join(baseDir, "resources", "app.asar"),
          appImagePath: Option.none(),
          platform: "win32",
          isPackaged: true,
          isDevelopment: false,
        },
        fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
        record: () => Effect.void,
        windowStarted,
        registerLinuxUrlHandler: Effect.void,
        appListeners,
        externalUrls,
        onExternalUrl: () => Deferred.succeed(externalOpened, undefined).pipe(Effect.asVoid),
        receivedWebLinks,
        activatedWindows,
        navigatedMainUrls,
        onNavigateMain: () => Deferred.succeed(returnNavigated, undefined).pipe(Effect.asVoid),
      });

      yield* Deferred.await(windowStarted);
      yield* Deferred.await(externalOpened);
      assert.deepEqual(externalUrls, ["https://auth.openai.com/api/accounts/authorize"]);
      assert.equal(receiveCodexAuthCallbackMock.mock.calls.length, 1);
      assert.deepEqual(receivedWebLinks, []);

      // Return deep link navigates through DesktopWindow.navigateMain rather than splash-activating activate.
      appListeners.get("second-instance")?.({}, [
        "syy3code.exe",
        `${APP_URL_SCHEME}://app/settings?instanceId=inst-1`,
      ]);
      yield* Deferred.await(returnNavigated);
      assert.deepEqual(activatedWindows, []);
      assert.deepEqual(navigatedMainUrls, [`${APP_URL_SCHEME}://app/settings?instanceId=inst-1`]);

      yield* (yield* DesktopShutdown.DesktopShutdown).request;
      yield* Fiber.join(app);
    }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);

it.effect("registers syy3code protocol on Windows and forwards second-instance links", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-desktop-app-" });
    const windowStarted = yield* Deferred.make<void>();
    const launchLinkReceived = yield* Deferred.make<void>();
    const secondLinkReceived = yield* Deferred.make<void>();
    const windowActivated = yield* Deferred.make<void>();
    const appListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
    const receivedWebLinks: string[] = [];
    const activatedWindows: string[] = [];
    const protocolRegistrations: string[] = [];
    const app = yield* runStubbedDesktop({
      localEnvironmentEnabled: false,
      args: ["syy3code.exe", "syy3code://new?prompt=launch"],
      environment: {
        path,
        baseDir,
        serverRoot: path.join(baseDir, "resources", "app.asar"),
        appImagePath: Option.none(),
        platform: "win32",
        isPackaged: true,
        isDevelopment: false,
      },
      fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
      record: () => Effect.void,
      windowStarted,
      registerLinuxUrlHandler: Effect.void,
      appListeners,
      receivedWebLinks,
      onWebLink: (url) =>
        url.includes("prompt=launch")
          ? Deferred.succeed(launchLinkReceived, undefined).pipe(Effect.asVoid)
          : url.includes("prompt=second")
            ? Deferred.succeed(secondLinkReceived, undefined).pipe(Effect.asVoid)
            : Effect.void,
      activatedWindows,
      onActivate: () => Deferred.succeed(windowActivated, undefined).pipe(Effect.asVoid),
      protocolRegistrations,
    });
    yield* Deferred.await(windowStarted);
    yield* Deferred.await(launchLinkReceived);
    assert.deepEqual(protocolRegistrations, ["syy3code"]);
    assert.deepEqual(receivedWebLinks, ["syy3code://new?prompt=launch"]);

    appListeners.get("second-instance")?.({}, ["syy3code.exe", "syy3code://new?prompt=second"]);
    yield* Deferred.await(secondLinkReceived);
    assert.deepEqual(receivedWebLinks, [
      "syy3code://new?prompt=launch",
      "syy3code://new?prompt=second",
    ]);

    appListeners.get("second-instance")?.({}, ["syy3code.exe", "--t3code-dev-supervised"]);
    appListeners.get("second-instance")?.({}, ["syy3code.exe"]);
    yield* Deferred.await(windowActivated);
    assert.deepEqual(activatedWindows, ["activate"]);

    yield* (yield* DesktopShutdown.DesktopShutdown).request;
    yield* Fiber.join(app);
  }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);

it.effect("reopens a launch that arrives after quit has closed every window", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-relaunch-" });
    const windowStarted = yield* Deferred.make<void>();
    const launchLinkReceived = yield* Deferred.make<void>();
    const relaunched = yield* Deferred.make<void>();
    const quitClosedWindows = yield* Ref.make(false);
    const appListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
    const relaunches: unknown[] = [];
    const activatedWindows: string[] = [];
    const app = yield* runStubbedDesktop({
      localEnvironmentEnabled: false,
      environment: {
        path,
        baseDir,
        serverRoot: path.join(baseDir, "resources", "app.asar"),
        appImagePath: Option.some("/apps/syy3code.AppImage"),
        platform: "linux",
        isPackaged: true,
        isDevelopment: false,
      },
      fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
      record: () => Effect.void,
      windowStarted,
      args: ["syy3code", "syy3code://new?prompt=launch"],
      // Delivered by preReadyInstance.configure, which also installs the handler under test.
      onWebLink: () => Deferred.succeed(launchLinkReceived, undefined).pipe(Effect.asVoid),
      registerLinuxUrlHandler: Effect.void,
      appListeners,
      activatedWindows,
      quitClosedWindows,
      onRelaunch: (options) =>
        Effect.sync(() => {
          relaunches.push(options);
        }).pipe(Effect.andThen(Deferred.succeed(relaunched, undefined))),
    });
    yield* Deferred.await(launchLinkReceived);
    yield* Ref.set(quitClosedWindows, true);
    appListeners.get("second-instance")?.({}, ["syy3code", "--flag"]);
    appListeners.get("second-instance")?.({}, ["syy3code", "--again"]);
    yield* Deferred.await(relaunched);
    assert.deepEqual(relaunches, [{ execPath: "/apps/syy3code.AppImage", args: ["--flag"] }]);
    assert.deepEqual(activatedWindows, []);

    yield* (yield* DesktopShutdown.DesktopShutdown).request;
    yield* Fiber.join(app);
  }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);

it.effect(
  "skips preReadyInstance.configure and home-import announcement when startup has already quit",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-quit-startup-" });
      const windowStarted = yield* Deferred.make<void>();
      const appListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
      const receivedWebLinks: string[] = [];
      const showMessageBoxes: Array<unknown> = [];
      const events: string[] = [];

      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: true,
        environment: { path, baseDir },
        fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
        record: (event) =>
          Effect.sync(() => {
            events.push(event);
          }),
        windowStarted,
        registerLinuxUrlHandler: Effect.void,
        appListeners,
        receivedWebLinks,
        showMessageBoxes,
        homeImport: {
          _tag: "Imported",
          source: "T3 Code",
          destination: path.join(baseDir, "userdata"),
          sourceWasRunning: true,
          leftConnectLink: false,
          skipped: [],
        },
        onReady: (quitting) => Ref.set(quitting, true),
      });

      yield* Effect.yieldNow;
      yield* (yield* DesktopShutdown.DesktopShutdown).request;
      yield* Fiber.join(app);

      // URL links must not be handed off or an import dialog shown if startup already aborted.
      appListeners.get("second-instance")?.({}, [
        "syy3code.exe",
        `${APP_URL_SCHEME}://new?prompt=ignored`,
      ]);
      yield* Effect.yieldNow;

      assert.isFalse(events.includes("backend"));
      assert.isFalse(yield* Deferred.isDone(windowStarted));
      assert.deepEqual(receivedWebLinks, []);
      assert.deepEqual(showMessageBoxes, []);
    }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);

it.effect.each(["Turn off and open", "Quit"])(
  "never starts a second server while the background service owns the home: %s",
  (choice) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-service-" });
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir);
      yield* fs.writeFileString(
        path.join(stateDir, "server-runtime.json"),
        JSON.stringify({ pid: process.pid, port: 3773, serviceManaged: true }),
      );
      const lock = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
      yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
      lock.exec("BEGIN EXCLUSIVE;");

      const events: string[] = [];
      const ready = yield* Deferred.make<void>();
      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: true,
        answerDialog: ({ buttons = [] }) => {
          assert.include(buttons, choice);
          return buttons.indexOf(choice);
        },
        environment: { platform: "win32", isPackaged: false, path, baseDir, stateDir },
        fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
        record: (event) =>
          Effect.suspend(() => {
            events.push(event);
            return event === "ready" ? Deferred.succeed(ready, undefined) : Effect.void;
          }),
        windowStarted: yield* Deferred.make<void>(),
        registerLinuxUrlHandler: Effect.void,
      });
      yield* Deferred.await(ready);
      yield* TestClock.adjust("1 minute");
      yield* (yield* DesktopShutdown.DesktopShutdown).request;
      yield* Fiber.join(app);

      assert.notInclude(events, "backend");
      assert.equal(events.includes("window"), choice === "Turn off and open");
      assert.equal(events.includes("quit"), choice === "Quit");
    }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);
