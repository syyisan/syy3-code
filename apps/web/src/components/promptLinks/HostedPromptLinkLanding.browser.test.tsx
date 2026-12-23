import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

vi.mock(import("~/hostedPairing"), async (original) => ({
  ...(await original()),
  isHostedStaticApp: () => true,
}));

import { useHostedPromptLinkLanding } from "./HostedPromptLinkLanding";

const OPENER_KEY = "t3code:prompt-link-opener";
const LINK = "/new?prompt=Fix%20the%20login";

function Landing() {
  return useHostedPromptLinkLanding(true);
}

function rememberOpener(opener: "app" | "browser"): Disposable {
  localStorage.setItem(OPENER_KEY, JSON.stringify(opener));
  return {
    [Symbol.dispose]() {
      localStorage.removeItem(OPENER_KEY);
      sessionStorage.clear();
    },
  };
}

it("shows a remembered choice and forgets it when it is cleared", async () => {
  using _opener = rememberOpener("browser");
  await using screen = await render(<Landing />, { router: LINK });
  const remember = screen.getByRole("checkbox", { name: "Remember my choice" });
  await expect.element(remember).toBeChecked();

  await userEvent.click(remember);

  await expect.element(remember).not.toBeChecked();
  expect(JSON.parse(localStorage.getItem(OPENER_KEY) ?? "null")).toBeNull();
});
