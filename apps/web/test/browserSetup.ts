import { beforeEach } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import { initializeI18n } from "../src/i18n/initializeI18n";

declare module "vite-plus/test/browser" {
  interface BrowserCommands {
    /** Defined in vite.config.ts. Moves Playwright's mouse off the page. */
    resetPointer: () => Promise<void>;
    /** Defined in vite.config.ts. Presses the primary button where the mouse is, without releasing. */
    pointerDown: () => Promise<void>;
    /** Defined in vite.config.ts. Releases the primary button. */
    pointerUp: () => Promise<void>;
    /** Defined in vite.config.ts. Turns the wheel where the mouse is. */
    pointerWheel: (deltaY: number) => Promise<void>;
    /** Defined in vite.config.ts. Evaluates an expression inside the iframe with this title. */
    evaluateInFrame: (title: string, expression: string) => Promise<unknown>;
    /** Defined in vite.config.ts. Puts emulated media features back to the project's own. */
    resetMedia: () => Promise<void>;
  }
}

// Files in one browser session share an origin, so storage a previous file persisted (a collapsed
// sidebar folder, say) would seed this file's stores when they load. Setup runs before those imports.
localStorage.clear();
sessionStorage.clear();
// The app also keeps each project's branch list in IndexedDB.
await Promise.all(
  (await indexedDB.databases()).map(
    ({ name }) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name!);
        // A connection the previous file still has open only delays this.
        request.addEventListener("success", () => resolve());
        request.addEventListener("error", () => reject(request.error));
      }),
  ),
);

// Playwright's mouse outlives each test and each file, so whatever the next test mounts
// under its last position starts hovered. Registered here rather than in render() so tests
// that mount without it are covered too. Before each test, not after: a timed-out test keeps
// running and can move the mouse after its own afterEach.
beforeEach(async () => {
  await Promise.all([commands.resetPointer(), commands.resetMedia()]);
  // Releases keys a previous test pressed and never released; the keyboard state outlives the test.
  await userEvent.cleanup();
});

// The app initializes GT at startup; components using its hooks need the same here.
initializeI18n(() => {});
