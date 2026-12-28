import { EnvironmentId, type ThreadPullRequestLink } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import {
  resolveThreadPullRequestBadge,
  ThreadPullRequestBadgeControl,
  ThreadRowLeadingStatus,
} from "./ThreadStatusIndicators";
import { InlineButton } from "./ui/button";

const environmentId = EnvironmentId.make("environment-test");

vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useProject: () => null,
  useServerConfigEnvironmentIds: () => new Set([environmentId]),
}));

it("updates palette PR status from linked snapshots without a legacy link or branch PR", async () => {
  const link: ThreadPullRequestLink = {
    host: "github.com",
    repository: "example/repo",
    number: 7,
    url: "https://github.com/example/repo/pull/7",
    source: "manual",
    linkedAt: "2026-01-01T00:00:00Z",
    stack: null,
    snapshot: {
      state: "merged",
      title: "Linked change",
      headBranch: "deleted-branch",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-01-03T00:00:00Z",
    },
  };
  const row = (pullRequest: ThreadPullRequestLink) => (
    <AppAtomRegistryProvider>
      <ThreadRowLeadingStatus
        thread={makeThreadFixture({
          environmentId,
          linkedPullRequest: null,
          branchPullRequest: null,
          pullRequests: [pullRequest],
        })}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(row(link));
  await expect.element(screen.getByLabelText("PR #7 - Merged: Linked change")).toBeVisible();
  await expect.element(screen.getByLabelText("PR #7, status pending")).not.toBeInTheDocument();

  await screen.rerender(row({ ...link, snapshot: null }));
  await expect.element(screen.getByLabelText("PR #7, status pending")).toBeVisible();
  await expect
    .element(screen.getByLabelText("PR #7 - Merged: Linked change"))
    .not.toBeInTheDocument();

  await screen.rerender(
    row({ ...link, snapshot: { ...link.snapshot!, state: "open", isDraft: true } }),
  );
  await expect.element(screen.getByLabelText("PR #7 - Draft: Linked change")).toBeVisible();
  await expect.element(screen.getByLabelText("PR #7, status pending")).not.toBeInTheDocument();
});

it("caps a badge's hover card at 8 pull requests and opens the full list from the rest", async () => {
  const pullRequests = Array.from({ length: 11 }, (_, index): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "example/repo",
    number: index + 1,
    url: `https://github.com/example/repo/pull/${index + 1}`,
    source: "manual",
    linkedAt: "2026-01-01T00:00:00Z",
    stack: null,
    snapshot: null,
  }));
  const onOpenList = vi.fn();
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ThreadPullRequestBadgeControl
        render={<InlineButton />}
        badge={resolveThreadPullRequestBadge(pullRequests)}
        pullRequests={pullRequests}
        number={1}
        url="https://github.com/example/repo/pull/1"
        status={null}
        onOpenList={onOpenList}
        onOpenPullRequest={vi.fn()}
        side="right"
      />
    </AppAtomRegistryProvider>,
  );
  await userEvent.hover(screen.getByRole("button"));
  const showAll = page.getByRole("button", { name: "+3 more in Linked items" });
  await expect.element(showAll).toBeVisible();
  expect(page.getByRole("listitem").elements()).toHaveLength(8);

  await showAll.click();
  expect(onOpenList).toHaveBeenCalledOnce();
});
