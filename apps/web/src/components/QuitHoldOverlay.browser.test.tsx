import type { DesktopBridge, QuitShortcutHintEvent } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { render, stubGlobal } from "../../test/render";

import { shortcutModifierStore } from "../shortcutModifierState";
import { QuitHoldOverlay } from "./QuitHoldOverlay";

it("forgets Ctrl once the shell takes the quit shortcut, since its release never arrives", async () => {
  let press: ((event: QuitShortcutHintEvent) => void) | undefined;
  stubGlobal("desktopBridge", {
    onQuitShortcut: (listener) => {
      press = listener;
      return () => {};
    },
  } satisfies Partial<DesktopBridge>);
  using _subscription = { [Symbol.dispose]: shortcutModifierStore.subscribe(() => {}) };
  await using _screen = await render(<QuitHoldOverlay />);
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true }),
  );
  expect(shortcutModifierStore.getSnapshot().ctrlKey).toBe(true);

  press?.({ state: "down", mode: "hold" });
  expect(shortcutModifierStore.getSnapshot().ctrlKey).toBe(false);
});
