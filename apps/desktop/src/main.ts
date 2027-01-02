import * as MacPermissions from "./permissions/MacPermissions.ts";
import { handleStdioError } from "./app/stdioErrors.ts";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error) => handleStdioError(error, stream.fd));
}

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Version output must flush before Electron exits, without acquiring the runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { RemoteT3RunnerOptions } from "@t3tools/ssh/tunnel";
import { WindowsPathRegistry, makeWindowsPathReader } from "@t3tools/shared/shell";

import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "./electron/ElectronPowerMonitor.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "./electron/ElectronSafeStorage.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronUpdater from "./electron/ElectronUpdater.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopApp from "./app/DesktopApp.ts";
import * as DesktopHomeImport from "./app/DesktopHomeImport.ts";
import { startAfterHomeImport } from "./app/DesktopHomeImportStart.ts";
import * as DesktopAppActivation from "./app/DesktopAppActivation.ts";
import * as DesktopWebLinks from "./app/DesktopWebLinks.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopConnectionCatalogStore from "./app/DesktopConnectionCatalogStore.ts";
import * as DesktopCustomFrontend from "./app/DesktopCustomFrontend.ts";
import * as DesktopCliCommand from "./app/DesktopCliCommand.ts";
import * as DesktopUninstall from "./app/DesktopUninstall.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopAssets from "./app/DesktopAssets.ts";
import * as DesktopClockFormat from "./app/DesktopClockFormat.ts";
import * as DesktopNetworkCost from "./app/DesktopNetworkCost.ts";
import * as DesktopPrimaryPaste from "./app/DesktopPrimaryPaste.ts";
import * as DesktopAlwaysOn from "./backend/DesktopAlwaysOn.ts";
import * as DesktopBackendConfiguration from "./backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopNetworkInterfaces from "./backend/DesktopNetworkInterfaces.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "./app/DesktopManagedPolicy.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopLinuxLauncherEntry from "./app/DesktopLinuxLauncherEntry.ts";
import * as DesktopLinuxUrlHandler from "./app/DesktopLinuxUrlHandler.ts";
import * as DesktopShutdown from "./app/DesktopShutdown.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopServerExposure from "./backend/DesktopServerExposure.ts";
import * as DesktopClientSettings from "./settings/DesktopClientSettings.ts";
import * as DesktopSavedEnvironments from "./settings/DesktopSavedEnvironments.ts";
import * as DesktopSnapShot from "./snapShot/DesktopSnapShot.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopPreReadyFileSystem from "./app/DesktopPreReadyFileSystem.ts";
import * as DesktopPreReadyInstance from "./app/DesktopPreReadyInstance.ts";
import * as DesktopPreReadyPlatform from "./app/DesktopPreReadyPlatform.ts";
import * as DesktopShellEnvironment from "./shell/DesktopShellEnvironment.ts";
import * as DesktopSshEnvironment from "./ssh/DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopLegacyLocalStorage from "./app/DesktopLegacyLocalStorage.ts";
import * as DesktopHostMonitor from "./hostMonitor/DesktopHostMonitor.ts";
import * as DesktopLowPowerMode from "./hostMonitor/DesktopLowPowerMode.ts";
import * as DesktopRendererHistory from "./hostMonitor/DesktopRendererHistory.ts";
import * as DesktopUpdatePolicy from "./updates/DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./updates/DesktopUpdates.ts";
import * as DeprecationList from "./updates/deprecationList.ts";
import * as BrowserImport from "./preview/BrowserImport/BrowserImport.ts";
import * as LinuxBrowserSecret from "./preview/BrowserImport/LinuxBrowserSecret.ts";
import * as AppleSpeech from "./speech/AppleSpeech.ts";
import * as BrowserSession from "./preview/BrowserSession.ts";
import * as DesktopBrowserHost from "./preview/DesktopBrowserHost.ts";
import * as LoopbackTunnel from "./preview/LoopbackTunnel.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PreviewPasskeys from "./preview/Passkeys.ts";
import * as DesktopActiveWork from "./window/DesktopActiveWork.ts";
import * as DesktopTray from "./window/DesktopTray.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";
import * as DesktopWslBackend from "./wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "./wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "./wsl/DesktopWslServerTree.ts";

if (process.argv.includes("--version")) {
  try {
    NodeFS.writeSync(process.stdout.fd, `${Electron.app.getVersion()}\n`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EPIPE") throw error;
  }
  Electron.app.exit(0);
}

const layerDesktopEnvironment = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* Effect.service(ElectronApp.ElectronApp).pipe(
      Effect.flatMap((app) => app.metadata),
    );
    const platform = yield* HostProcess.Platform;
    const processArch = yield* HostProcess.Architecture;
    return DesktopEnvironment.layer({
      dirname: __dirname,
      homeDirectory: NodeOS.homedir(),
      platform,
      processArch,
      ...metadata,
    });
  }),
);

const readBundledRemoteRuntime = Effect.fn("desktop.readBundledRemoteRuntime")(function* (
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  base: RemoteT3RunnerOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const localArchiveDir = path.join(environment.resourcesPath, "remote-runtime");
  const version = yield* fs
    .readFileString(path.join(localArchiveDir, "VERSION"))
    .pipe(Effect.orElseSucceed(() => ""));
  return version.trim() === ""
    ? base
    : { ...base, archiveVersion: version.trim(), localArchiveDir };
});

const layerDesktopSshEnvironment = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const env = yield* HostProcess.Environment;
    const runtimeContext = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
    >();
    return DesktopSshEnvironment.layer({
      // Resolve per connect, after installing the login shell environment.
      resolveCliRunner: Effect.suspend(() => {
        const runner = DesktopSshEnvironment.resolveDesktopSshCliRunner(environment, env);
        return runner.nodeScriptPath === undefined
          ? readBundledRemoteRuntime(environment, runner).pipe(Effect.provide(runtimeContext))
          : Effect.succeed(runner);
      }),
      resolveLauncherId: yield* Effect.cached(
        DesktopSshEnvironment.readOrCreateLauncherId(
          environment.path.join(environment.stateDir, "ssh-launcher-id"),
        ).pipe(Effect.provide(runtimeContext)),
      ),
    });
  }),
);

const layerElectron = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronMenu.layer,
  ElectronPowerMonitor.layer,
  ElectronProtocol.layer,
  ElectronSafeStorage.layer,
  ElectronShell.layer,
  ElectronTheme.layer,
  ElectronUpdater.layer,
  ElectronWindow.layer,
  DesktopIpc.layer(Electron.ipcMain).pipe(Layer.provide(ElectronWindow.layer)),
);

const layerDesktopFoundation = Layer.mergeAll(
  MacPermissions.layer,
  DesktopManagedPolicy.layer,
  DesktopState.layer,
  DesktopShutdown.layer,
  DesktopLegacyLocalStorage.layer,
  DesktopAppSettings.layer,
  DesktopClientSettings.layer,
  DesktopActiveWork.layer,
  DesktopConnectionCatalogStore.layer.pipe(Layer.provideMerge(DesktopSavedEnvironments.layer)),
  DesktopAssets.layer,
  DesktopPrimaryPaste.layer,
  DesktopClockFormat.layer,
  DesktopObservability.layer,
  DesktopRendererHistory.layer,
  AppleSpeech.layer,
).pipe(Layer.provideMerge(layerDesktopEnvironment));

const layerDesktopSsh = layerDesktopSshEnvironment.pipe(
  Layer.provideMerge(DesktopSshPasswordPrompts.layer()),
);

const layerDesktopServerExposure = DesktopServerExposure.layer.pipe(
  Layer.provideMerge(DesktopNetworkInterfaces.layer),
  Layer.provideMerge(layerDesktopFoundation),
);

const layerDesktopPreview = PreviewManager.layer.pipe(
  Layer.provideMerge(LoopbackTunnel.layer),
  Layer.provideMerge(DesktopBrowserHost.layer),
  // IPC needs both services on the same BrowserSession.
  Layer.provideMerge(BrowserImport.layer.pipe(Layer.provide(LinuxBrowserSecret.layer))),
  Layer.provideMerge(BrowserSession.layer),
  Layer.provideMerge(PreviewPasskeys.layer),
  Layer.provideMerge(layerDesktopFoundation),
);

const layerDesktopWindow = DesktopWindow.layer.pipe(
  Layer.provideMerge(layerDesktopServerExposure),
  Layer.provideMerge(layerDesktopPreview),
);

const layerDesktopSnapShot = DesktopSnapShot.layer.pipe(
  Layer.provideMerge(layerDesktopWindow),
  Layer.provideMerge(layerDesktopFoundation),
);
const layerDesktopTray = DesktopTray.layer.pipe(
  Layer.provideMerge(layerDesktopWindow),
  Layer.provideMerge(layerDesktopFoundation),
);
const layerDesktopAppActivation = DesktopAppActivation.layer.pipe(
  Layer.provide(layerDesktopWindow),
);

const layerDesktopShellEnvironment = DesktopShellEnvironment.layer.pipe(
  Layer.provide(
    Layer.succeed(
      WindowsPathRegistry,
      makeWindowsPathReader(() => import("koffi")),
    ),
  ),
);

const layerDesktopWslEnvironment = DesktopWslEnvironment.layer.pipe(
  Layer.provide(
    Layer.succeed(
      DesktopWslEnvironment.WslServiceRegistry,
      DesktopWslEnvironment.makeWslServiceRegistryReader(() => import("koffi")),
    ),
  ),
);

const layerDesktopCliCommand = DesktopCliCommand.layer.pipe(
  Layer.provide(
    Layer.succeed(
      DesktopCliCommand.WindowsUserPathStore,
      DesktopCliCommand.makeWindowsUserPathStore(() => import("koffi")),
    ),
  ),
);

const desktopMain = DesktopLifecycle.makeRunMain();
const layerDesktopLifecycle = DesktopLifecycle.layer(desktopMain.takeOverSignals);

const layerDesktopBackend = DesktopBackendPool.layer.pipe(
  // The same layer as the application's, so both share one quit state.
  Layer.provide(layerDesktopLifecycle),
  Layer.provideMerge(DesktopAppIdentity.layer),
  Layer.provideMerge(DesktopBackendConfiguration.layer),
  Layer.provideMerge(layerDesktopWslEnvironment),
  Layer.provideMerge(DesktopWslServerTree.layer),
  Layer.provideMerge(DesktopHostMonitor.layer.pipe(Layer.provide(DesktopLowPowerMode.layer))),
  Layer.provideMerge(layerDesktopShellEnvironment),
  Layer.provideMerge(layerDesktopWindow),
);

const layerDesktopWslBackend = DesktopWslBackend.layer.pipe(
  Layer.provideMerge(layerDesktopBackend),
);

const layerDesktopLocalEnvironmentAuth = DesktopLocalEnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerDesktopBackend),
);

const layerDesktopApplication = Layer.mergeAll(
  layerDesktopLifecycle,
  layerDesktopAppActivation,
  DesktopWebLinks.layer,
  DesktopApplicationMenu.layer,
  DesktopLinuxUrlHandler.layer,
  layerDesktopCliCommand,
  DesktopUninstall.layer.pipe(Layer.provide(layerDesktopCliCommand)),
).pipe(
  Layer.provideMerge(DesktopLinuxLauncherEntry.layer),
  Layer.provideMerge(DesktopCustomFrontend.layer),
  Layer.provideMerge(layerDesktopSnapShot),
  Layer.provideMerge(layerDesktopTray),
  Layer.provideMerge(
    DesktopUpdates.layer.pipe(
      Layer.provide(DesktopUpdatePolicy.layer),
      Layer.provide(DeprecationList.layer),
      Layer.provide(DesktopNetworkCost.layer),
      Layer.provide(DesktopAlwaysOn.layer),
      // The same layer as the foundation's, so the policy is still read once.
      Layer.provide(DesktopManagedPolicy.layer),
    ),
  ),
  // Updates closes the same tunnels the SSH IPC opens before quitAndInstall.
  Layer.provideMerge(layerDesktopSsh),
  Layer.provideMerge(layerDesktopWslBackend),
  Layer.provideMerge(layerDesktopLocalEnvironmentAuth),
);

// Layer runtime without Clerk.
const layerDesktopApplicationRuntime = layerDesktopApplication.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(NodeHttpClient.layerUndici),
  Layer.provideMerge(NetService.layer),
  Layer.provideMerge(layerElectron),
);

// Pre-ready setup runs before Electron is ready, so it gets the synchronous FileSystem.
const layerDesktopPreReadyInstance = DesktopPreReadyInstance.layer.pipe(
  Layer.provide(DesktopPreReadyFileSystem.layer),
  Layer.provideMerge(ElectronShell.layer),
  Layer.provideMerge(layerDesktopEnvironment),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ElectronApp.layer),
);

const layerDesktopPreReadyPlatform = DesktopPreReadyPlatform.layer.pipe(
  Layer.provide(DesktopPreReadyFileSystem.layer),
  Layer.provide(NodeServices.layer),
);

// Claim userData and single-instance lock before constructing runtime layers.
const layerDesktopRuntime = layerDesktopPreReadyInstance.pipe(
  Layer.flatMap((preReadyContext) =>
    layerDesktopApplicationRuntime.pipe(
      Layer.provideMerge(Layer.succeedContext(preReadyContext)),
      Layer.provide(DesktopPreReadyPlatform.layerWaylandOutputWatch),
    ),
  ),
  Layer.provideMerge(layerDesktopPreReadyPlatform),
  Layer.provideMerge(NodeServices.layer),
);

const importUpstreamHome = Effect.gen(function* () {
  return DesktopHomeImport.importHomeAtStartup({
    env: yield* HostProcess.Environment,
    homeDirectory: NodeOS.homedir(),
    isPackaged: Electron.app.isPackaged,
    platform: yield* HostProcess.Platform,
    now: DateTime.formatIso(yield* DateTime.now),
  });
});

// Synchronous and before the app starts: it must finish before anything creates the new home, and
// blocking here keeps Electron from becoming ready before userData is set.
const homeImport: Exit.Exit<DesktopHomeImport.HomeImportOutcome> = process.argv.includes(
  "--version",
)
  ? Exit.succeed({ _tag: "NotNeeded" })
  : Effect.runSyncExit(importUpstreamHome);

startAfterHomeImport(homeImport, DesktopHomeImport.startupImportHomes(NodeOS.homedir()), {
  start: (outcome) =>
    DesktopApp.program.pipe(
      Effect.provide(layerDesktopRuntime),
      Effect.provideService(DesktopHomeImport.DesktopHomeImport, outcome),
      desktopMain.runMain,
    ),
  showErrorBox: Electron.dialog.showErrorBox,
  exit: (code) => Electron.app.exit(code),
});
