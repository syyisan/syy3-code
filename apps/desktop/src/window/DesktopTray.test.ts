import { assert, beforeEach, describe, it } from "@effect/vitest";
import { DEFAULT_CLIENT_SETTINGS, type WindowCloseBehavior } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({
  trays: [] as Array<{
    image: unknown;
    destroyed: boolean;
    menu: Array<{ label?: string; click?: () => void }>;
    click?: () => void;
  }>,
  trayFails: false,
  imageIsEmpty: false,
  hostAvailable: true,
  iconRegistered: true,
}));

vi.mock("electron", () => ({
  Tray: class {
    readonly entry: (typeof fake.trays)[number];
    constructor(image: unknown) {
      if (fake.trayFails) throw new Error("no tray");
      this.entry = { image, destroyed: false, menu: [] };
      fake.trays.push(this.entry);
    }
    setToolTip() {}
    setContextMenu(menu: (typeof fake.trays)[number]["menu"]) {
      this.entry.menu = menu;
    }
    on(_event: string, listener: () => void) {
      this.entry.click = listener;
    }
    destroy() {
      this.entry.destroyed = true;
    }
  },
  Menu: { buildFromTemplate: (template: unknown) => template },
  nativeImage: {
    createFromPath: (path: string) => ({
      resize: () => ({ path, isEmpty: () => fake.imageIsEmpty }),
    }),
  },
}));
vi.mock("./LinuxTrayHost.ts", async () => {
  const { sync } = await import("effect/Effect");
  return {
    linuxTrayHostAvailable: sync(() => fake.hostAvailable),
    linuxTrayIconRegistered: sync(() => fake.iconRegistered),
  };
});

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopTray from "./DesktopTray.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const liveTrays = () => fake.trays.filter((tray) => !tray.destroyed);

const run = <A, E>(
  input: {
    readonly platform?: NodeJS.Platform;
    readonly behavior?: WindowCloseBehavior;
    readonly windowVisible?: boolean;
    readonly events?: string[];
  },
  effect: Effect.Effect<A, E, DesktopTray.DesktopTray | DesktopState.DesktopState>,
) => {
  const record = (event: string) => Effect.sync(() => void input.events?.push(event));
  const window = {
    isDestroyed: () => false,
    isVisible: () => input.windowVisible ?? true,
  } as Electron.BrowserWindow;
  return effect.pipe(
    Effect.provide(
      DesktopTray.layer.pipe(
        Layer.provideMerge(DesktopState.layer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: input.platform ?? "win32",
              displayName: "syy3code",
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
            Layer.mock(DesktopAssets.DesktopAssets)({
              iconPaths: Effect.succeed({
                ico: Option.some("/icon.ico"),
                icns: Option.none(),
                png: Option.some("/icon.png"),
              }),
            }),
            Layer.mock(DesktopWindow.DesktopWindow)({ activate: record("activate") }),
            Layer.mock(ElectronApp.ElectronApp)({ quit: record("quit") }),
            Layer.mock(ElectronWindow.ElectronWindow)({
              currentMainOrFirst: Effect.succeedSome(window),
            }),
            DesktopClientSettings.layerTest(
              Option.some({
                ...DEFAULT_CLIENT_SETTINGS,
                windowCloseBehavior: input.behavior ?? "tray",
              }),
            ),
          ),
        ),
      ),
    ),
  );
};

const prepareTray = Effect.gen(function* () {
  return yield* yield* Ref.get((yield* DesktopState.DesktopState).prepareTray);
});

describe("DesktopTray", () => {
  beforeEach(() => {
    fake.trays.length = 0;
    fake.trayFails = false;
    fake.imageIsEmpty = false;
    fake.hostAvailable = true;
    fake.iconRegistered = true;
  });

  it.effect("opens the window and quits from the icon", () => {
    const events: string[] = [];
    return run(
      { events },
      Effect.gen(function* () {
        yield* (yield* DesktopTray.DesktopTray).initialize;
        const [tray] = fake.trays;
        assert.equal(tray?.image, "/icon.ico");
        assert.deepEqual(
          tray?.menu.flatMap((item) => item.label ?? []),
          ["Open syy3code", "Quit syy3code"],
        );
        tray?.click?.();
        tray?.menu[0]?.click?.();
        tray?.menu[2]?.click?.();
        assert.deepEqual(events, ["activate", "activate", "quit"]);
      }),
    );
  });

  it.effect.each(["ask", "close", "minimize"] as const)("shows no icon for %s", (behavior) =>
    run(
      { behavior },
      Effect.gen(function* () {
        yield* (yield* DesktopTray.DesktopTray).initialize;
        assert.deepEqual(fake.trays, []);
      }),
    ),
  );

  it.effect("shows no icon on macOS, where the app already outlives its window", () =>
    run(
      { platform: "darwin" },
      Effect.gen(function* () {
        yield* (yield* DesktopTray.DesktopTray).initialize;
        assert.isFalse(yield* prepareTray);
        assert.deepEqual(fake.trays, []);
      }),
    ),
  );

  it.effect("brings a hidden window back when the setting leaves the tray", () => {
    const events: string[] = [];
    return run(
      { events, windowVisible: false },
      Effect.gen(function* () {
        const tray = yield* DesktopTray.DesktopTray;
        // Every settings write configures the tray, so an unchanged value must do nothing.
        yield* tray.configure(true);
        yield* tray.configure(true);
        assert.equal(fake.trays.length, 1);
        assert.deepEqual(events, []);

        yield* tray.configure(false);
        assert.deepEqual(liveTrays(), []);
        assert.deepEqual(events, ["activate"]);

        yield* tray.configure(false);
        assert.deepEqual(events, ["activate"]);
      }),
    );
  });

  it.effect.each([
    { problem: "Electron cannot create it", platform: "win32", set: () => (fake.trayFails = true) },
    { problem: "the image is empty", platform: "linux", set: () => (fake.imageIsEmpty = true) },
    { problem: "no tray host runs", platform: "linux", set: () => (fake.hostAvailable = false) },
  ] as const)("refuses to hide the window when $problem", ({ platform, set }) =>
    run(
      { platform },
      Effect.gen(function* () {
        set();
        yield* (yield* DesktopTray.DesktopTray).initialize;
        assert.isFalse(yield* prepareTray);
      }),
    ),
  );

  it.effect("recreates a Linux icon the tray host does not list, and keeps one it does", () =>
    run(
      { platform: "linux" },
      Effect.gen(function* () {
        yield* (yield* DesktopTray.DesktopTray).initialize;
        assert.isTrue(yield* prepareTray);
        assert.equal(fake.trays.length, 1);

        fake.iconRegistered = false;
        assert.isTrue(yield* prepareTray);
        assert.equal(fake.trays.length, 2);
        assert.equal(liveTrays().length, 1);
      }),
    ),
  );

  it.effect("removes the icon when the app shuts down", () =>
    Effect.gen(function* () {
      yield* run(
        {},
        Effect.gen(function* () {
          yield* (yield* DesktopTray.DesktopTray).initialize;
          assert.equal(liveTrays().length, 1);
        }),
      );
      assert.deepEqual(liveTrays(), []);
    }),
  );
});
