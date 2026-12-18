import { codexAuthDeliveryUrl, readCodexAuthHandoff } from "@t3tools/shared/codexAuthHandoff";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { promptLinkAppPath } from "@t3tools/shared/promptLinks";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { readPairingAppLink } from "@t3tools/shared/remote";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { CodexAuthCallbackError, receiveCodexAuthCallback } from "./CodexAuthCallback.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopState from "./DesktopState.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";

const { logWarning } = makeComponentLogger("desktop-pre-ready");

// Matches devSupervisedLaunchFlag in apps/desktop/scripts/dev-electron.mjs.
const DEV_SUPERVISED_LAUNCH_FLAG = "--t3code-dev-supervised";

export class DesktopPreReadyInstance extends Context.Service<
  DesktopPreReadyInstance,
  {
    readonly userDataPath: string;
    readonly configure: Effect.Effect<
      void,
      never,
      | ElectronApp.ElectronApp
      | DesktopState.DesktopState
      | DesktopWindow.DesktopWindow
      | DesktopWebLinks.DesktopWebLinks
      | Scope.Scope
    >;
  }
>()("@t3tools/desktop/app/DesktopPreReadyInstance") {}

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronApp = yield* ElectronApp.ElectronApp;
  const shell = yield* ElectronShell.ElectronShell;
  const executablePath = yield* HostProcess.ExecutablePath;
  const expectedDesktopOrigin = `${ElectronProtocol.getDesktopOrigin(environment.isDevelopment)}/`;

  // Must run synchronously before Electron readiness and before runtime layers initialize.
  const userDataPath = yield* DesktopUserData.resolveUserDataPath(environment);
  yield* electronApp.setPath("userData", userDataPath);

  if (!(yield* electronApp.requestSingleInstanceLock)) {
    yield* electronApp.quit;
    return yield* Effect.interrupt;
  }

  // Chromium opens these caches at the first event-loop turn, before ready.
  yield* DesktopUserData.clearStaleGpuCaches({
    userDataPath,
    electronVersion: process.versions.electron,
  });

  const isHandledAppUrl = (url: string) =>
    readCodexAuthHandoff(url, environment.isDevelopment) !== undefined ||
    Boolean(providerAuthReturnUrl(url)?.startsWith(expectedDesktopOrigin)) ||
    promptLinkAppPath(url) !== null ||
    readPairingAppLink(url) !== null;

  const pendingSecondInstances: Array<ReadonlyArray<string>> = [];
  let handleSecondInstance = (argv: ReadonlyArray<string>) => {
    pendingSecondInstances.push(argv);
  };
  yield* electronApp.on("second-instance", (_event: unknown, argv: ReadonlyArray<string>) => {
    handleSecondInstance(argv);
  });

  const pendingOpenUrls: Array<string> = [];
  let handleOpenUrl = (url: string) => {
    if (!isHandledAppUrl(url)) return false;
    pendingOpenUrls.push(url);
    return true;
  };
  yield* electronApp.on("open-url", (event: { preventDefault: () => void }, url: string) => {
    if (handleOpenUrl(url)) event.preventDefault();
  });

  const configure = Effect.gen(function* () {
    const app = yield* ElectronApp.ElectronApp;
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    const webLinks = yield* DesktopWebLinks.DesktopWebLinks;
    const { quitClosedWindows } = yield* DesktopState.DesktopState;
    const context = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(context);

    const startProviderAuthHandoff = (value: string | undefined) => {
      if (!value) return false;
      const request = readCodexAuthHandoff(value, environment.isDevelopment);
      if (!request) return false;
      void runPromise(
        Effect.gen(function* () {
          yield* app.whenReady;
          yield* Effect.tryPromise({
            try: (signal) =>
              receiveCodexAuthCallback(
                request.authorizationUrl,
                (url) => runPromise(shell.openExternal(url)),
                (callbackUrl) => codexAuthDeliveryUrl(request, callbackUrl),
                signal,
              ),
            catch: () =>
              new CodexAuthCallbackError({
                detail:
                  "Could not receive hosted web ChatGPT sign-in. Retry or use the redirect URL in the web app.",
              }),
          });
        }).pipe(
          Effect.catchCause((cause) =>
            logWarning("Could not complete ChatGPT desktop handoff.", {
              isDevelopment: environment.isDevelopment,
              cause: Cause.pretty(cause),
            }),
          ),
        ),
      );
      return true;
    };

    const resumeProviderAuth = (value: string | undefined) => {
      const destination = providerAuthReturnUrl(value);
      if (!destination?.startsWith(expectedDesktopOrigin)) return false;
      void runPromise(
        desktopWindow
          .navigateMain(destination)
          .pipe(
            Effect.catchCause((cause) =>
              logWarning("Could not return to provider setup", { cause: Cause.pretty(cause) }),
            ),
          ),
      );
      return true;
    };

    const openAppLink = (value: string | undefined) => {
      if (!value || (promptLinkAppPath(value) === null && readPairingAppLink(value) === null)) {
        return false;
      }
      void runPromise(webLinks.receive(value));
      return true;
    };

    const args = yield* HostProcess.Arguments;
    args.some(
      (value) => startProviderAuthHandoff(value) || resumeProviderAuth(value) || openAppLink(value),
    );

    handleOpenUrl = (url) =>
      startProviderAuthHandoff(url) || resumeProviderAuth(url) || openAppLink(url);
    for (const url of pendingOpenUrls.splice(0)) handleOpenUrl(url);

    let relaunchAfterQuit = false;
    handleSecondInstance = (argv) => {
      // dev-electron.mjs tags its launches. One that lost the single-instance lock to a
      // window still running must not pull that window forward.
      if (argv?.includes(DEV_SUPERVISED_LAUNCH_FLAG)) return;
      // Quit has closed every window but still holds the lock, so this launch already quit.
      // Electron starts it again once this process exits.
      if (Ref.getUnsafe(quitClosedWindows)) {
        if (relaunchAfterQuit) return;
        relaunchAfterQuit = true;
        // An AppImage's executable lives in a mount that goes away with this process.
        const execPath = Option.getOrElse(
          environment.platform === "linux" ? environment.appImagePath : Option.none<string>(),
          () => executablePath,
        );
        void runPromise(app.relaunch({ execPath, args: argv?.slice(1) ?? [] }));
        return;
      }
      if (
        argv?.some(
          (value) =>
            startProviderAuthHandoff(value) || resumeProviderAuth(value) || openAppLink(value),
        )
      ) {
        return;
      }
      void runPromise(desktopWindow.activate.pipe(Effect.ignore));
    };
    for (const argv of pendingSecondInstances.splice(0)) handleSecondInstance(argv);
  }).pipe(Effect.withSpan("desktop.preReadyInstance.configure"));

  return DesktopPreReadyInstance.of({
    userDataPath,
    configure,
  });
});

export const layer = Layer.effect(DesktopPreReadyInstance, make);
