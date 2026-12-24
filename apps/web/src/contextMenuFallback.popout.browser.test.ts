import { expect, it, vi } from "vite-plus/test";

import { showContextMenuFallback } from "./contextMenuFallback";

const popout = vi.hoisted(() => ({ current: undefined as { window: Window } | undefined }));
vi.mock(import("./threadPopoutStore"), async (original) => ({
  ...(await original()),
  focusedThreadPopout: () => popout.current as never,
}));

it("opens in the focused thread pop-out and closes when that window takes a press", async () => {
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
  expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
  expect(view.document.querySelector('[data-context-menu="true"]')?.textContent).toBe("Copy");

  // A press during the opening gesture's own frame is ignored, so press until one counts.
  await vi.waitFor(() => {
    view.document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(view.document.querySelector('[data-context-menu="true"]')).toBeNull();
  });
  await expect(result).resolves.toBeNull();
});
