import { expect, it, vi } from "vite-plus/test";

import { createLocalApi } from "./localApi";

it("opens a link in a tab that gets neither our window nor our address", async () => {
  const realOpen = window.open.bind(window);
  let tab: Window | null = null;
  const open = vi.spyOn(window, "open").mockImplementation((...args) => (tab = realOpen(...args)));
  // Same origin, so the loaded page stays readable from here.
  const url = new URL("/?opened-link", window.location.href).href;
  try {
    await createLocalApi().shell.openExternal(url);
    await expect.poll(() => tab?.location.href).toBe(url);
    expect(tab!.opener).toBeNull();
    expect(tab!.document.referrer).toBe("");
  } finally {
    tab?.close();
    open.mockRestore();
  }
});
