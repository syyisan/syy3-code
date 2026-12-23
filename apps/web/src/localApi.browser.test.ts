import { expect, it, vi } from "vite-plus/test";

import { createLocalApi } from "./localApi";

it("opens a link in a tab that gets neither our window nor our address", async () => {
  const open = vi.spyOn(window, "open");
  const openedTab = () => open.mock.results[0]?.value as Window | null | undefined;
  // Same origin, so the loaded page stays readable from here.
  const url = new URL("/?opened-link", window.location.href).href;
  try {
    await createLocalApi().shell.openExternal(url);
    await expect.poll(() => openedTab()?.location.href).toBe(url);
    expect(openedTab()!.opener).toBeNull();
    expect(openedTab()!.document.referrer).toBe("");
  } finally {
    openedTab()?.close();
    open.mockRestore();
  }
});
