import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type { KeyboardEvent } from "react";
import { expect, it, vi } from "vite-plus/test";

import { handleHighlightedPinKeyDown } from "./useEnvironmentPin";

it("toggles a pin once while its shortcut is held", () => {
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+p", command: "thread.pin" },
  ]);
  const onToggle = vi.fn();
  const press = (repeat: boolean) => {
    const nativeEvent = {
      type: "keydown",
      key: "P",
      code: "KeyP",
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      repeat,
    };
    const preventDefault = vi.fn();
    const highlighted = { dataset: { pinItemId: "laptop" } };
    handleHighlightedPinKeyDown(
      {
        ...nativeEvent,
        nativeEvent,
        currentTarget: { querySelector: () => highlighted },
        preventDefault,
        stopPropagation: vi.fn(),
      } as unknown as KeyboardEvent<HTMLElement>,
      keybindings,
      ["server", "laptop"],
      (item) => item,
      onToggle,
    );
    expect(preventDefault).toHaveBeenCalledOnce();
  };
  press(false);
  press(true);
  press(true);
  expect(onToggle).toHaveBeenCalledExactlyOnceWith("laptop");
});
