import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { msg } from "gt-i18n";

import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import { linuxTrayHostAvailable, linuxTrayIconRegistered } from "./LinuxTrayHost.ts";

export class DesktopTray extends Context.Service<
  DesktopTray,
  {
    /** Shows the icon when the saved window close behavior is "tray". */
    readonly initialize: Effect.Effect<void>;
    readonly configure: (enabled: boolean) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopTray") {}

const { logWarning } = makeComponentLogger("desktop-tray");

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const assets = yield* DesktopAssets.DesktopAssets;
  const state = yield* DesktopState.DesktopState;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const mutex = yield* Semaphore.make(1);
  let tray: Electron.Tray | null = null;

  const activate = desktopWindow.activate.pipe(
    Effect.catchCause((cause) => logWarning("failed to reveal the desktop window", { cause })),
  );

  const applyContextMenu = (target: Electron.Tray) => {
    const appName = environment.displayName;
    target.setContextMenu(
      Electron.Menu.buildFromTemplate([
        {
          label: m(msg("Open {appName}"), { appName }),
          click: () => void runPromise(activate),
        },
        { type: "separator" },
        {
          label: m(msg("Quit {appName}"), { appName }),
          click: () => void runPromise(electronApp.quit),
        },
      ]),
    );
  };

  const unsubscribeLocaleChange = onLocaleChange(() => {
    if (tray === null) return;
    try {
      applyContextMenu(tray);
    } catch (cause) {
      void runPromise(logWarning("failed to translate the tray menu", { cause }));
    }
  });

  const destroyTray = Effect.sync(() => {
    const previous = tray;
    tray = null;
    previous?.destroy();
  });

  const createTray = Effect.gen(function* () {
    if (tray !== null || environment.platform === "darwin") return;
    const iconPaths = yield* assets.iconPaths;
    const iconPath = Option.getOrNull(
      environment.platform === "win32" ? iconPaths.ico : iconPaths.png,
    );
    // Electron accepts an image it cannot decode and then shows an invisible icon.
    const image =
      iconPath === null
        ? null
        : environment.platform === "win32"
          ? iconPath
          : Electron.nativeImage.createFromPath(iconPath).resize({ width: 32, height: 32 });
    if (image === null || (typeof image !== "string" && image.isEmpty())) {
      yield* logWarning("no tray icon image is available");
      return;
    }
    const created = new Electron.Tray(image);
    tray = created;
    created.setToolTip(environment.displayName);
    applyContextMenu(created);
    created.on("click", () => void runPromise(activate));
  }).pipe(
    Effect.catchCause((cause) =>
      destroyTray.pipe(
        Effect.ignoreCause,
        Effect.andThen(logWarning("failed to create the tray icon", { cause })),
      ),
    ),
  );

  const removeTray = Effect.gen(function* () {
    if (tray === null) return;
    yield* destroyTray;
    const mainWindow = yield* electronWindow.currentMainOrFirst;
    if (
      Option.isSome(mainWindow) &&
      !mainWindow.value.isDestroyed() &&
      !mainWindow.value.isVisible()
    ) {
      yield* activate;
    }
  }).pipe(Effect.catchCause((cause) => logWarning("failed to remove the tray icon", { cause })));

  const prepareTray = Effect.gen(function* () {
    if (environment.platform === "linux") {
      if (!(yield* linuxTrayHostAvailable)) return false;
      // Electron looks for a tray host only when it creates the icon, so an icon older than the
      // host never shows up there.
      if (tray !== null && !(yield* linuxTrayIconRegistered)) yield* destroyTray;
    }
    yield* createTray;
    return tray !== null;
  }).pipe(
    mutex.withPermits(1),
    Effect.catchCause((cause) =>
      logWarning("failed to prepare the tray icon", { cause }).pipe(Effect.as(false)),
    ),
    Effect.withSpan("desktop.tray.prepare"),
  );

  yield* Ref.set(state.prepareTray, prepareTray);
  yield* Effect.addFinalizer(() =>
    Effect.sync(unsubscribeLocaleChange).pipe(
      Effect.andThen(Ref.set(state.prepareTray, Effect.succeed(false))),
      Effect.andThen(destroyTray),
    ),
  );

  return DesktopTray.of({
    initialize: clientSettings.get.pipe(
      Effect.flatMap((stored) =>
        Option.isSome(stored) && stored.value.windowCloseBehavior === "tray"
          ? createTray
          : Effect.void,
      ),
      // Covers the read too, so a change made meanwhile is applied after it, not overwritten.
      mutex.withPermits(1),
      Effect.catch((error) =>
        logWarning("could not read client settings for the tray icon", { message: error.message }),
      ),
      Effect.withSpan("desktop.tray.initialize"),
    ),
    configure: Effect.fn("desktop.tray.configure")(function* (enabled) {
      yield* mutex.withPermits(1)(enabled ? createTray : removeTray);
    }),
  });
});

export const layer = Layer.effect(DesktopTray, make);
