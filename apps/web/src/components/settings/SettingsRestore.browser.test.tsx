import {
  type ClientSettings,
  type ClientSettingsPatch,
  DEFAULT_CLIENT_SETTINGS,
  ServerSettings,
} from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useSettingsRestore } from "./SettingsPanels";

const state = vi.hoisted(() => ({
  settings: null as ClientSettings | null,
  patches: [] as ClientSettingsPatch[],
  listeners: new Set<() => void>(),
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_CLIENT_SETTINGS,
    )) as never,
  updateClientSettings: async (patch) => {
    state.patches.push(patch);
    state.settings = { ...(state.settings ?? DEFAULT_CLIENT_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  },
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
  it("resets only settings of this device", async () => {
    state.patches.length = 0;
    state.settings = { ...DEFAULT_CLIENT_SETTINGS, wordWrap: !DEFAULT_CLIENT_SETTINGS.wordWrap };
    await using screen = await render(<RestoreProbe />);

    await screen.getByRole("button", { name: "Restore: Word wrap" }).click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    const reset = Object.keys(state.patches[0] ?? {});
    expect(reset).toContain("wordWrap");
    expect(reset.filter((key) => key in ServerSettings.fields)).toEqual([]);
  });

  it("lists and resets the thread details items that have their own reset button", async () => {
    state.settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: { branch: false, usage: true },
      threadDetailsUsageEnabled: true,
    };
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
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: { usage: false, context: false },
      threadDetailsUsageEnabled: true,
    };
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Thread details/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.threadDetailsItems).toEqual({});
    expect(state.settings?.threadDetailsUsageEnabled).toBe(false);
  });

  it("lists and resets a changed sidebar thread row", async () => {
    state.settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { top: ["title"], hidden: ["agents"] },
    };
    await using screen = await render(<RestoreProbe />);

    await screen.getByRole("button", { name: "Restore: Sidebar thread rows" }).click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.sidebarRowLayout).toEqual({});
  });

  it("lists and resets font smoothing", async () => {
    state.settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      fontSmoothing: false,
    };
    await using screen = await render(<RestoreProbe />);

    await expect
      .element(screen.getByRole("button", { name: /Font smoothing/ }))
      .toBeInTheDocument();
    await screen.getByRole("button").click();
    await expect.element(screen.getByRole("button", { name: "Restore: nothing" })).toBeVisible();
    expect(state.settings?.fontSmoothing).toBe(true);
  });
});
