import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

vi.mock(import("~/hostedPairing"), async (original) => ({
  ...(await original()),
  isHostedStaticApp: () => true,
}));

// The app link must not leave the test page, so it only changes the hash.
vi.mock(import("@t3tools/shared/promptLinks"), async (original) => ({
  ...(await original()),
  promptLinkDeepLink: () => "#launched-app",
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

it("launches the app once per visit, not again when the same page is reloaded", async () => {
  using _opener = rememberOpener("app");
  const takeLaunch = () => {
    const launched = window.location.hash === "#launched-app";
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    return launched;
  };
  await using screen = await render(<Landing key="visit" />, { router: LINK });
  await expect.element(screen.getByText("Fix the login")).toBeVisible();
  expect(takeLaunch()).toBe(true);

  await screen.rerender(<Landing key="reload" />);
  await expect.element(screen.getByText("Fix the login")).toBeVisible();
  expect(takeLaunch()).toBe(false);

  await act(() => screen.router!.history.push(LINK));
  await screen.rerender(<Landing key="second visit" />);
  expect(takeLaunch()).toBe(true);
});
