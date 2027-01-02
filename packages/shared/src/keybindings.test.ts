import { expect, it } from "vite-plus/test";

import { parseKeybindingShortcut } from "./keybindings.ts";

it.each([
  ["mod+up", "arrowup"],
  ["mod+down", "arrowdown"],
  ["mod+left", "arrowleft"],
  ["mod+right", "arrowright"],
  ["mod+return", "enter"],
  ["mod+del", "delete"],
  ["mod+esc", "escape"],
  ["mod+space", " "],
  ["mod+k", "k"],
])("reads %s as the key a browser reports", (shortcut, key) => {
  expect(parseKeybindingShortcut(shortcut)).toMatchObject({ key, modKey: true });
});
