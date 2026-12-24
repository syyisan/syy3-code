import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

const persistence = vi.hoisted(() => ({
  getClientSettings: vi.fn(),
  setClientSettings: vi.fn(async () => undefined),
}));
vi.mock(import("../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ persistence })) as never,
}));

import { render } from "../../test/render";
import { QRCodeSvg } from "../components/ui/qr-code";
import { useBroadcastModeShown } from "../hooks/useBroadcastMode";
import {
  __resetClientSettingsPersistenceForTests,
  ensureClientSettingsHydrated,
} from "../hooks/useSettings";
import { startBroadcastNames } from "../state/broadcastNames";
import { toggleBroadcastMode } from "./broadcastModeCommand";

function Probe() {
  return (
    <>
      <output>{useBroadcastModeShown() ? "on" : "off"}</output>
      <QRCodeSvg value="https://example.com" />
    </>
  );
}

it("says the mode is on while unreadable settings keep details hidden, and can turn it off", async () => {
  using _error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  __resetClientSettingsPersistenceForTests();
  persistence.getClientSettings.mockRejectedValue(new Error("unreadable"));
  startBroadcastNames();
  await ensureClientSettingsHydrated().catch(() => undefined);
  await using screen = await render(<Probe />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("on");
  await expect.element(screen.getByText("Hidden by broadcast mode")).toBeVisible();
  expect(screen.container.querySelector("svg")).toBeNull();

  // Still unreadable: nothing is revealed.
  await toggleBroadcastMode();
  await expect.element(screen.getByRole("status")).toHaveTextContent("on");

  persistence.getClientSettings.mockResolvedValue(DEFAULT_CLIENT_SETTINGS);
  await toggleBroadcastMode();
  await expect.element(screen.getByRole("status")).toHaveTextContent("off");
  await vi.waitFor(() => expect(screen.container.querySelector("svg")).not.toBeNull());
});
