import {
  DEFAULT_SNOOZE_PRESETS,
  DEFAULT_UNIFIED_SETTINGS,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useSettingsRestore } from "./SettingsPanels";

const state = vi.hoisted(() => ({
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: async () => true } })) as never,
}));

function RestoreProbe() {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore();
  return (
    <button type="button" onClick={() => void restoreDefaults()}>
      Restore: {changedSettingLabels.join(", ") || "nothing"}
    </button>
  );
}

describe("Restore device defaults", () => {
  it("does not list snooze options that only differ from the defaults in row order", async () => {
    // After 3 PM the Snooze row lists "Today 6 PM" before "In 3 hours" and saves in that order.
    const [oneHour, threeHours, today, ...later] = DEFAULT_SNOOZE_PRESETS;
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      snoozePresets: [oneHour!, today!, threeHours!, ...later],
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
  });

  it("lists and resets the thread details items that have their own reset button", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      threadDetailsItems: { branch: false, usage: true },
      threadDetailsUsageEnabled: true,
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Thread details/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.threadDetailsItems).toEqual({});
    expect(state.settings?.threadDetailsUsageEnabled).toBe(false);
  });

  it("resets the retired Labs flag even when the visible thread details match the defaults", async () => {
    // Turning Usage and Context on through the old Labs toggle and then off one by one leaves this state.
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      threadDetailsItems: { usage: false, context: false },
      threadDetailsUsageEnabled: true,
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Thread details/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.threadDetailsItems).toEqual({});
    expect(state.settings?.threadDetailsUsageEnabled).toBe(false);
  });

  it("lists and resets font smoothing", async () => {
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      fontSmoothing: false,
    } as UnifiedSettings;
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Font smoothing/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.fontSmoothing).toBe(true);
  });
});
