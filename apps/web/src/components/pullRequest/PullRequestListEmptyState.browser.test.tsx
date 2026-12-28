import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import { PullRequestListEmptyState } from "./PullRequestListEmptyState";

const search = (props: Partial<ComponentProps<typeof PullRequestListEmptyState>>) =>
  render(
    <PullRequestListEmptyState
      query="timetable"
      filtered={false}
      searching={false}
      searchErrors={[]}
      hasProjects
      canLoadMore={false}
      loadingMore={false}
      refreshing={false}
      onClearQuery={vi.fn()}
      onLoadMore={vi.fn()}
      onRefresh={vi.fn()}
      {...props}
    />,
  );

it("says a refused search did not finish, and why", async () => {
  await using screen = await search({
    searchErrors: [{ message: "acme/web is limited." }, { message: "acme/docs is limited." }],
  });
  await expect
    .element(screen.getByText("Could not finish searching for “timetable”"))
    .toBeVisible();
  await expect
    .element(screen.getByText("acme/web is limited. 1 more project could not be searched."))
    .toBeVisible();
});

it("offers more pages when the pages read so far have no match", async () => {
  const onLoadMore = vi.fn();
  await using screen = await search({ canLoadMore: true, onLoadMore });
  await screen.getByRole("button", { name: "Load more pull requests" }).click();
  expect(onLoadMore).toHaveBeenCalledOnce();
});

it("shortens a long query without splitting a flag", async () => {
  await using screen = await search({ query: `${"q".repeat(46)}🇯🇵 rest` });
  await expect.element(screen.getByText(`Nothing matches “${"q".repeat(46)}…”`)).toBeVisible();
});
