import { expect, it } from "vite-plus/test";

import { planThreadUndo } from "./threadUndo.ts";

it("restores a pinned thread's active order before its pin when undoing settle", () => {
  const pinned = {
    pinnedAt: "2026-04-10T09:00:00.000Z",
    pinOrderKey: "p1",
    activeOrderKey: "a1",
    activeOrderAt: "2026-04-10T08:00:00.000Z",
    unsettledAt: null,
  };
  // The server rejects active reorders on pinned threads, so the order must precede the pin.
  expect(planThreadUndo("settle", pinned)).toEqual([
    { action: "unsettle", restoreUnsettledAt: null },
    { action: "reorderActive", orderKey: "a1", orderedAt: "2026-04-10T08:00:00.000Z" },
    { action: "pin", orderKey: "p1" },
  ]);
});
