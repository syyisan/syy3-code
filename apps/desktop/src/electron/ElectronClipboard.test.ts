import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const electron = vi.hoisted(() => {
  const listeners = new Map<string, () => void>();
  return {
    focused: true,
    listeners,
    write: vi.fn(async (_items: ReadonlyArray<{ formats: Record<string, unknown> }>) => undefined),
    has: vi.fn(async () => true),
    clear: vi.fn(),
    emit: (event: string) => {
      const listener = listeners.get(event);
      listeners.delete(event);
      listener?.();
    },
  };
});

vi.mock("electron", () => ({
  app: {
    once: (event: string, listener: () => void) => electron.listeners.set(event, listener),
    removeListener: (event: string) => electron.listeners.delete(event),
    commandLine: { getSwitchValue: () => "wayland" },
  },
  BrowserWindow: { getFocusedWindow: () => (electron.focused ? {} : null) },
  clipboard: { write: electron.write, has: electron.has, clear: electron.clear },
  ClipboardItem: class {
    readonly formats: Record<string, unknown>;
    constructor(formats: Record<string, unknown>) {
      this.formats = formats;
    }
  },
}));

import { writeClipboardFile, writeClipboardPng } from "./ElectronClipboard.ts";

const png = Uint8Array.of(1, 2, 3);
const layerSession = (environment: NodeJS.ProcessEnv) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.Environment, environment),
  );
const layerWayland = layerSession({ XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" });
// The copy and its focus listeners run on native promises, with no event to await.
const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 5 }));

beforeEach(() => {
  electron.focused = true;
});
afterEach(() => {
  electron.listeners.clear();
  vi.clearAllMocks();
});

/** Copies while focused, then loses and regains the focus right after the write. */
const copyAndSwitchAway = Effect.gen(function* () {
  yield* writeClipboardPng(png);
  yield* settle;
  electron.focused = false;
  electron.emit("browser-window-blur");
  yield* settle;
  electron.focused = true;
  electron.emit("browser-window-focus");
  yield* settle;
});

it.effect("refuses to copy an image on Wayland without the focus", () =>
  Effect.gen(function* () {
    electron.focused = false;
    const error = yield* writeClipboardPng(png).pipe(Effect.flip);
    expect(error._tag).toBe("ClipboardUnfocusedError");
    expect(electron.write).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layerWayland)),
);

it.effect("holds a file copy on Wayland until the app has the focus again", () =>
  Effect.gen(function* () {
    electron.focused = false;
    const copy = yield* writeClipboardFile({ "text/uri-list": "file:///a" }).pipe(Effect.forkChild);
    yield* settle;
    expect(electron.write).not.toHaveBeenCalled();
    electron.focused = true;
    electron.emit("browser-window-focus");
    yield* Fiber.join(copy);
    expect(electron.write.mock.calls[0]![0][0]!.formats).toMatchObject({
      "text/uri-list": "file:///a",
    });
  }).pipe(Effect.provide(layerWayland)),
);

it.effect("copies without the focus and adds no marker outside Wayland", () =>
  Effect.gen(function* () {
    electron.focused = false;
    yield* writeClipboardPng(png);
    expect(Object.keys(electron.write.mock.calls[0]![0][0]!.formats)).toEqual(["image/png"]);
  }).pipe(Effect.provide(layerSession({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }))),
);

it.effect("gives up a copy the compositor dropped, so another app's copy stays", () =>
  Effect.gen(function* () {
    // Chromium claims the copy until it is cleared; the compositor never took it.
    electron.has.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    yield* copyAndSwitchAway;
    expect(electron.clear).toHaveBeenCalledOnce();
    expect(electron.write).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layerWayland)),
);

it.effect("puts back a copy the compositor holds", () =>
  Effect.gen(function* () {
    yield* copyAndSwitchAway;
    expect(electron.clear).toHaveBeenCalledOnce();
    expect(electron.write).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(layerWayland)),
);

it.effect("leaves the clipboard alone when the focus stays", () =>
  Effect.gen(function* () {
    yield* writeClipboardPng(png);
    yield* settle;
    yield* TestClock.adjust("2 seconds");
    yield* settle;
    electron.emit("browser-window-blur");
    yield* settle;
    expect(electron.has).not.toHaveBeenCalled();
    expect(electron.write).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(layerWayland)),
);
