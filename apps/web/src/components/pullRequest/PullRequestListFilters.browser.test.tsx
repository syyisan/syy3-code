import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestFilterOptions: (() => ({
    labels: [],
    authors: [],
    error: null,
    isPending: false,
  })) as never,
}));

import { initializeI18n } from "~/i18n/initializeI18n";
import { render } from "../../../test/render";
import { PullRequestFiltersMenu, PullRequestSearchInput } from "./PullRequestListFilters";

it("counts an author's loaded merges in the UI language", async () => {
  const translations = await getTranslationsSnapshot("de");
  using _locale = {
    [Symbol.dispose]() {
      // GTProvider leaves its locale in a cookie; this sets it back to English.
      initializeI18n(() => {});
    },
  };
  const author = (login: string, mergedCount: number) => ({
    actor: { login, name: null, avatarUrl: null },
    count: mergedCount,
    mergedCount,
  });
  await using _screen = await render(
    <GTProvider locale="de" translations={translations}>
      <PullRequestFiltersMenu
        state="open"
        stateOptions={[]}
        onState={() => {}}
        involvement="all"
        involvementOptions={[]}
        onInvolvement={() => {}}
        filters={{}}
        onFilters={() => {}}
        authorOptions={[author("ada", 1), author("grace", 2)]}
        optionScope={[]}
        host={undefined}
        hostOptions={[]}
        onHost={() => {}}
        server={undefined}
        serverOptions={[]}
        onServer={() => {}}
        projects={[]}
        projectId={undefined}
        projectEnvironmentId={undefined}
        unavailable={new Map()}
        onProject={() => {}}
      />
    </GTProvider>,
  );

  await userEvent.click(page.getByRole("button"));
  await userEvent.click(page.getByRole("menuitem", { name: /^Autor/ }));

  await expect.element(page.getByText("1 Merge geladen", { exact: true })).toBeVisible();
  await expect.element(page.getByText("2 Merges geladen", { exact: true })).toBeVisible();
});

it("shows the restored search after going back instead of the typed text", async () => {
  const searchInput = (value: string) => (
    <PullRequestSearchInput
      value={value}
      label="Search"
      placeholder="Search"
      onChange={() => {}}
      onSubmit={() => undefined}
    />
  );
  await using screen = await render(searchInput(""));
  await screen.router!.navigate({ to: "/", search: { q: "second" } });
  const input = screen.getByLabelText("Search");
  await input.fill("typed");
  await expect.element(input).toHaveValue("typed");

  screen.router!.history.back();
  await screen.rerender(searchInput("first"));
  await expect.element(input).toHaveValue("first");
});
