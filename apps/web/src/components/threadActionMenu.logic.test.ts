import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadActionMenuItems,
  canMarkLatestRunUnread,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  isUnread: false,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("offers to mark an unread result read, and a read one unread", () => {
    const markIds = (isUnread: boolean) =>
      buildThreadActionMenuItems({ ...baseState, isUnread })
        .map((item) => item.id)
        .filter((id) => id.startsWith("mark-"));
    expect(markIds(true)).toEqual(["mark-read"]);
    expect(markIds(false)).toEqual(["mark-unread"]);
  });

  it("copies the thread link without opening a submenu", () => {
    const items = buildThreadActionMenuItems({ ...baseState, branch: "main" });
    expect(items.map((item) => item.id)).toContain("copy-thread");
    expect(items.find((item) => item.id === "copy")?.children?.map((child) => child.id)).toEqual([
      "copy-path",
      "copy-branch",
      "copy-thread-id",
    ]);
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});

describe("canMarkLatestRunUnread", () => {
  it("refuses a scheduled check that said nothing", () => {
    const run = { status: "completed", completedAt: "2026-08-07T15:00:00Z" };
    expect(canMarkLatestRunUnread(run, { latestRunQuiet: false })).toBe(true);
    expect(canMarkLatestRunUnread(run, { latestRunQuiet: true })).toBe(false);
  });
});
