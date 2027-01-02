import { expect, it, vi } from "vite-plus/test";

import { showContextMenuFallback } from "./contextMenuFallback";

const popout = vi.hoisted(() => ({
  current: undefined as { window: Window } | undefined,
  lastInput: undefined as { window: Window } | undefined,
  inputWindowListeners: new Set<() => void>(),
}));
vi.mock(import("./threadPopoutStore"), async (original) => ({
  ...(await original()),
  focusedThreadPopout: () => popout.current as never,
  lastInputThreadPopout: () => popout.lastInput as never,
  onInputWindowChange: (listener) => {
    popout.inputWindowListeners.add(listener);
    return () => popout.inputWindowListeners.delete(listener);
  },
}));

it("opens in the thread pop-out the user pressed and closes when that window takes a press", async () => {
  const view = window.open("about:blank", "", "popup,width=480,height=320");
  if (view === null) throw new Error("expected pop-out window to open");
  using _popout = {
    [Symbol.dispose]: () => {
      popout.current = undefined;
      popout.lastInput = undefined;
      view.close();
    },
  };
  popout.current = { window: view };
  popout.lastInput = popout.current;

  const result = showContextMenuFallback([{ id: "copy", label: "Copy" }], { x: 10, y: 10 });
  expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
  expect(view.document.querySelector('[data-context-menu="true"]')?.textContent).toBe("Copy");

  // A press during the opening gesture's own frame is ignored, so press until one counts.
  await vi.waitFor(() => {
    view.document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(view.document.querySelector('[data-context-menu="true"]')).toBeNull();
  });
  await expect(result).resolves.toBeNull();
});

it("opens in the main window the user pressed while a pop-out keeps the keyboard", async () => {
  const view = window.open("about:blank", "", "popup,width=480,height=320");
  if (view === null) throw new Error("expected pop-out window to open");
  using _popout = {
    [Symbol.dispose]: () => {
      popout.current = undefined;
      view.close();
    },
  };
  popout.current = { window: view };

  const result = showContextMenuFallback([{ id: "copy", label: "Copy" }], { x: 10, y: 10 });
  expect(view.document.querySelector('[data-context-menu="true"]')).toBeNull();
  expect(document.querySelector('[data-context-menu="true"]')?.textContent).toBe("Copy");

  for (const listener of popout.inputWindowListeners) listener();
  expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
  await expect(result).resolves.toBeNull();
});
