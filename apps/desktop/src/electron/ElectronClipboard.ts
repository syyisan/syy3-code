import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Electron from "electron";

import { isWaylandSession } from "../snapShot/snapShot.ts";

class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()("ClipboardWriteError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not write to the clipboard.";
  }
}

class ClipboardUnfocusedError extends Schema.TaggedError<ClipboardUnfocusedError>()(
  "ClipboardUnfocusedError",
  {},
) {
  override get message(): string {
    return `${APP_NAME} lost focus before the image was copied. Copy it again.`;
  }
}

type ClipboardFormats = ConstructorParameters<typeof Electron.ClipboardItem>[0];

const OWN_COPY_FORMAT = 'electron application/osclipboard;format="application/x-t3code-copy"';

export const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

const windowBlurred = Effect.callback<void>((resume) => {
  if (!Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onBlur = () => resume(Effect.void);
  Electron.app.once("browser-window-blur", onBlur);
  return Effect.sync(() => Electron.app.removeListener("browser-window-blur", onBlur));
});

const attempt = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new ClipboardWriteError({ cause }) });

const writes = Semaphore.makeUnsafe(1);

// The native promise can still write after interruption. Record success before allowing cleanup.
const write = (formats: ClipboardFormats, onWritten = Effect.void) =>
  attempt(() => Electron.clipboard.write([new Electron.ClipboardItem(formats)])).pipe(
    Effect.andThen(onWritten),
    Effect.uninterruptible,
  );

const isWayland = Effect.gen(function* () {
  return isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment);
});

let latestWrite = 0;

/**
 * Electron learns late that the focus is gone, and encoding an image takes long enough to lose it,
 * so a write that started focused can still be dropped. Chromium then answers every paste with it.
 */
const releaseDroppedWrite = Effect.fn("ElectronClipboard.releaseDroppedWrite")(function* (
  formats: ClipboardFormats,
  current: number,
) {
  if (Option.isNone(yield* windowBlurred.pipe(Effect.timeoutOption("1 second")))) return;
  yield* windowFocused;
  const hasOwnCopy = attempt(() => Electron.clipboard.has(OWN_COPY_FORMAT));
  yield* writes.withPermit(
    Effect.gen(function* () {
      if (
        current !== latestWrite ||
        !Electron.BrowserWindow.getFocusedWindow() ||
        !(yield* hasOwnCopy)
      )
        return;
      // Only after Chromium gives up its claim does it show what the compositor holds. If that is not
      // this copy, the write was dropped and another app's copy must stay. X11 has no such second view,
      // but there another app's copy ends the claim by itself.
      // Before any script runs, Chromium sets this switch to the platform it picked, if none was given.
      if (Electron.app.commandLine.getSwitchValue("ozone-platform") === "wayland") {
        Electron.clipboard.clear();
        if (!(yield* hasOwnCopy)) return;
      }
      yield* write(formats);
    }),
  );
});

/**
 * Wayland compositors silently drop a clipboard write from an app without the keyboard focus, and
 * wlroots ones also drop it from XWayland. Chromium still believes it owns the clipboard, so this app
 * then pastes the dropped copy over anything copied later in another app.
 */
const writeFocused = Effect.fn("ElectronClipboard.writeFocused")(function* (
  formats: ClipboardFormats,
  onWritten = Effect.void,
) {
  const current = ++latestWrite;
  const ownCopy = { ...formats, [OWN_COPY_FORMAT]: "1" };
  yield* write(ownCopy, onWritten);
  yield* releaseDroppedWrite(ownCopy, current).pipe(
    Effect.catch((error) => Effect.logWarning("Could not check a clipboard write.", error)),
    Effect.forkDetach,
  );
});

/** Waits for the focus on Wayland, since a file can take minutes to download. */
export const writeClipboardFile = Effect.fn("ElectronClipboard.writeFile")(function* (
  formats: ClipboardFormats,
  onWritten = Effect.void,
) {
  if (!(yield* isWayland)) return yield* writes.withPermit(write(formats, onWritten));
  yield* writes.withPermit(windowFocused.pipe(Effect.andThen(writeFocused(formats, onWritten))));
});

/** Fails without the focus on Wayland: a late write would replace what was copied since. */
export const writeClipboardPng = Effect.fn("ElectronClipboard.writePng")(function* (
  png: Uint8Array,
) {
  const formats = { "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }) };
  if (!(yield* isWayland)) return yield* writes.withPermit(write(formats));
  if (!Electron.BrowserWindow.getFocusedWindow()) return yield* new ClipboardUnfocusedError();
  yield* writes.withPermit(
    Effect.gen(function* () {
      if (!Electron.BrowserWindow.getFocusedWindow()) return yield* new ClipboardUnfocusedError();
      yield* writeFocused(formats);
    }),
  );
});
