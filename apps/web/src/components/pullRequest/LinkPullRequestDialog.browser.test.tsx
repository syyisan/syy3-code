import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const changeLink = vi.hoisted(() => vi.fn());
vi.mock(import("~/hooks/usePullRequestLinking"), async (original) => ({
  ...(await original()),
  usePullRequestLinking: (() => ({
    mode: "multiple",
    canLink: () => true,
    changeLink,
  })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));

vi.mock(import("~/lib/openPullRequestLink"), async (original) => ({
  ...(await original()),
  usePullRequestPreviewTarget: ((environmentId: string, url: string) => ({
    environmentId,
    input: { url },
  })) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  linkedPullRequestDetailAtom: ((target: unknown) => target) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((target: unknown) => ({
    data:
      target === null
        ? null
        : {
            title: "Fix the login",
            state: "open",
            isDraft: true,
            author: null,
            baseBranch: "main",
          },
  })) as never,
}));

import { RegistryContext } from "@effect/atom-react";

import { initializeI18n } from "~/i18n/initializeI18n";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import { LinkPullRequestDialogHost, openLinkPullRequestDialog } from "./LinkPullRequestDialog";

it("focuses the reference input when the dialog opens", async () => {
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <LinkPullRequestDialogHost />
    </RegistryContext.Provider>,
  );
  await act(() =>
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    }),
  );

  await expect.element(page.getByPlaceholder("Pull request URL or #42")).toHaveFocus();
});

it("shows the pull request a reference names, and Enter that confirms an IME does not link it", async () => {
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <LinkPullRequestDialogHost />
    </RegistryContext.Provider>,
  );
  await act(() =>
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("other-thread"),
    }),
  );
  const input = page.getByPlaceholder("Pull request URL or #42");
  await userEvent.fill(input, "https://github.com/acme/web/pull/7");

  await expect.element(page.getByText("Fix the login", { exact: true })).toBeVisible();
  await expect.element(page.getByText("ghost wants to merge into main")).toBeVisible();
  await expect.element(page.getByText("Draft", { exact: true })).toBeVisible();

  await act(() => {
    input
      .element()
      .dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }),
      );
  });
  expect(changeLink).not.toHaveBeenCalled();
});

it("shows the number error in the UI language when the thread has no repository", async () => {
  // GTProvider leaves its locale in a cookie; this sets it back to English.
  initializeI18n(() => {});
  appAtomRegistry.reset();
  const translations = await getTranslationsSnapshot("de");
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <GTProvider locale="de" translations={translations}>
        <LinkPullRequestDialogHost />
      </GTProvider>
    </RegistryContext.Provider>,
  );
  await act(() =>
    openLinkPullRequestDialog({
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    }),
  );

  await page.getByRole("textbox").fill("123");
  await userEvent.keyboard("{Enter}");

  await expect
    .element(
      page.getByText(
        "Füge die vollständige Pull-Request-URL ein. Dieser Thread hat kein Repository, in dem die Nummer aufgelöst werden kann.",
      ),
    )
    .toBeVisible();
  expect(page.getByText(/this thread has no repository/).query()).toBeNull();
  initializeI18n(() => {});
  appAtomRegistry.reset();
});
