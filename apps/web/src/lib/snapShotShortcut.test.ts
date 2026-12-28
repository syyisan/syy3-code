import { describe, expect, it } from "vite-plus/test";

import {
  parseDesktopSnapShotShortcut,
  snapShotKeybindingConflict,
  snapShotShortcutKeyLabels,
} from "./snapShotShortcut";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

describe("desktop-approved window capture shortcut labels", () => {
  it.each([
    ["Press <Shift><Control>2", ["Ctrl", "⇧", "2"]],
    ["Ctrl+Shift+8", ["Ctrl", "⇧", "8"]],
    ["Meta+F12", ["Super", "F12"]],
    ["<Primary><Alt>Return", ["Ctrl", "Alt", "Enter"]],
    ["<Super>Left", ["Super", "Left"]],
    ["<Control>space", ["Ctrl", "Space"]],
    ["<Control>plus", ["Ctrl", "+"]],
    ["Ctrl++", ["Ctrl", "+"]],
    ["<Control>Page_Up", ["Ctrl", "PageUp"]],
    ["<Shift>Page_Down", ["⇧", "PageDown"]],
    ["Press <Control>equal", ["Ctrl", "="]],
    ["Press <Super>Print", ["Super", "Printscreen"]],
  ])("formats %s using the shared keycap labels", (label, expected) => {
    const shortcut = parseDesktopSnapShotShortcut(label);
    expect(shortcut).not.toBeNull();
    expect(snapShotShortcutKeyLabels(shortcut!, "Linux")).toEqual(expected);
  });

  it.each([
    "",
    "Ctrl+",
    "Press the shortcut configured in your desktop",
    "<Unknown>2",
    "<Control>UnknownKey",
  ])("does not guess keys from an unrecognized description: %s", (label) => {
    expect(parseDesktopSnapShotShortcut(label)).toBeNull();
  });
});

describe("snapShotKeybindingConflict", () => {
  const conflict = (when: string) =>
    snapShotKeybindingConflict(
      parseDesktopSnapShotShortcut("ctrl+alt+9")!,
      compileResolvedKeybindingsConfig([{ key: "ctrl+alt+9", command: "terminal.toggle", when }]),
      "Linux x86_64",
    );

  it.each(["false", "isMac", "isWeb && terminalFocus", "!isDesktop || isMac"])(
    "ignores a binding that can never match here: %s",
    (when) => expect(conflict(when)).toBeNull(),
  );

  it.each(["!isMac", "terminalFocus", "isDesktop && !terminalFocus"])(
    "still reports a binding that can match here: %s",
    (when) => expect(conflict(when)).toBe("terminal.toggle"),
  );
});
