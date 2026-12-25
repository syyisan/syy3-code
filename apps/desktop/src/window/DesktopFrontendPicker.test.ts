// @effect-diagnostics nodeBuiltinImport:off -- The fake window needs Electron's synchronous event emitter.
import * as NodeEvents from "node:events";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { serverFingerprint } from "../electron/FrontendServer.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import type { CustomFrontend } from "../settings/DesktopAppSettings.ts";
import { PICKER_ORIGIN } from "./DesktopFrontendPages.ts";
import { pickCustomFrontend } from "./DesktopFrontendPicker.ts";

const pick = Effect.fnUntraced(function* (input: {
  readonly saved: CustomFrontend | null;
  readonly candidate: CustomFrontend;
  readonly response: number;
}) {
  const asked: string[] = [];
  let approved: boolean | undefined;
  const webContents = Object.assign(new NodeEvents.EventEmitter(), {
    setWindowOpenHandler: () => undefined,
  });
  const picker = Object.assign(new NodeEvents.EventEmitter(), {
    webContents,
    isDestroyed: () => false,
    destroy: () => undefined,
    loadURL: () => {
      queueMicrotask(() =>
        webContents.emit(
          "will-navigate",
          { preventDefault: () => undefined },
          `${PICKER_ORIGIN}/use?source=http://picked`,
        ),
      );
      return Promise.resolve();
    },
  });
  yield* pickCustomFrontend(Effect.succeed(input.saved), (_, approve) =>
    approve(input.candidate).pipe(
      Effect.map((result) => {
        approved = result;
        return undefined;
      }),
    ),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ElectronWindow.ElectronWindow, {
          main: Effect.succeedNone,
          create: () => Effect.succeed(picker as unknown as Electron.BrowserWindow),
        }),
        Layer.mock(ElectronDialog.ElectronDialog, {
          showMessageBox: (options) => {
            asked.push(options.detail ?? "");
            return Effect.succeed({ response: input.response, checkboxChecked: false });
          },
        }),
        Layer.mock(ElectronShell.ElectronShell, {}),
        Layer.succeed(DesktopEnvironment.DesktopEnvironment, {} as never),
        NodeServices.layer,
      ),
    ),
  );
  return { asked, approved };
});

describe("pickCustomFrontend", () => {
  it.effect.each([
    "http://127.0.0.1:5733",
    "https://localhost:5733",
    "http://[::1]:5733",
    "https://dev.example.ts.net",
  ])("asks before trusting %s for the first time", (server) =>
    Effect.gen(function* () {
      const candidate = { server, publicKey: "key" };
      const declined = yield* pick({ saved: null, candidate, response: 0 });
      assert.isFalse(declined.approved);
      assert.lengthOf(declined.asked, 1);
      assert.include(declined.asked[0], serverFingerprint("key"));
      assert.isTrue((yield* pick({ saved: null, candidate, response: 1 })).approved);
    }),
  );

  it.effect("asks again only when the key at a trusted address changes", () =>
    Effect.gen(function* () {
      const saved = { server: "http://127.0.0.1:5733", publicKey: "key" };
      const same = yield* pick({ saved, candidate: saved, response: 0 });
      assert.deepEqual(same, { asked: [], approved: true });
      const candidate = { ...saved, publicKey: "other key" };
      const changed = yield* pick({ saved, candidate, response: 0 });
      assert.isFalse(changed.approved);
      assert.lengthOf(changed.asked, 1);
    }),
  );
});
