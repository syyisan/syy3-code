import { afterEach, expect, it, vi } from "vite-plus/test";

import { setFileDragActive } from "./components/Sidebar.logic";
import { type ThreadPopout, useThreadPopoutStore } from "./threadPopoutStore";

afterEach(() => {
  useThreadPopoutStore.setState({ popouts: [] });
  vi.unstubAllGlobals();
});

it.each(["main window", "pop-out"])("clears a file drag that ends in the %s", (source) => {
  const main = new EventTarget();
  const popout = new EventTarget();
  vi.stubGlobal("window", main);
  useThreadPopoutStore.setState({ popouts: [{ window: popout } as unknown as ThreadPopout] });
  const setActive = vi.fn();

  setFileDragActive(setActive, true);
  (source === "main window" ? main : popout).dispatchEvent(new Event("dragend"));
  expect(setActive.mock.calls).toEqual([[true], [false]]);

  // A finished drag leaves no listener behind for the next one to trip over.
  main.dispatchEvent(new Event("dragend"));
  popout.dispatchEvent(new Event("dragend"));
  expect(setActive).toHaveBeenCalledTimes(2);
});
