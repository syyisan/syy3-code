import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const read = vi.hoisted(() => ({ result: vi.fn() }));
vi.mock(import("~/state/use-atom-query-runner"), () => ({
  useAtomQueryRunner: (() => read.result) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: null,
    dataUpdatedAt: 0,
    error: null,
    failure: null,
    isPending: false,
    isSuccess: false,
    refresh: () => undefined,
  })) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  useSharedPullRequestSummary: (() => null) as never,
}));

import { render } from "../../../test/render";
import { PullRequestLinkPreview } from "./PullRequestLinkPreview";

// GitHub writes every bare `#12` through `/issues/`, so a click cannot tell a pull request from
// an issue until the host answers.
const referenceUrl = "https://github.com/owner/repo/issues/12";
const pullRequestUrl = "https://github.com/owner/repo/pull/12";

function renderReference(handlers: {
  readonly onOpenPullRequest: (url: string) => boolean;
  readonly onOpenFallback: (url: string) => Promise<void>;
}) {
  return render(
    <PullRequestLinkPreview
      link={<a href={referenceUrl}>#12</a>}
      originalUrl={referenceUrl}
      confirmBeforeOpen
      target={{
        environmentId: EnvironmentId.make("environment"),
        input: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 12 },
      }}
      {...handlers}
    />,
  );
}

it("opens a reference the host answers as a pull request in the pull request panel", async () => {
  read.result.mockResolvedValue({ _tag: "Success", value: { url: pullRequestUrl } });
  const onOpenPullRequest = vi.fn(() => true);
  const onOpenFallback = vi.fn(async () => undefined);
  await using screen = await renderReference({ onOpenPullRequest, onOpenFallback });

  await userEvent.click(screen.getByRole("link"));

  await vi.waitFor(() => expect(onOpenPullRequest).toHaveBeenCalledWith(pullRequestUrl));
  expect(onOpenFallback).not.toHaveBeenCalled();
});

it("opens a reference the host does not know as a pull request as the issue link", async () => {
  read.result.mockResolvedValue(AsyncResult.failure(Cause.fail("not found")));
  const onOpenPullRequest = vi.fn(() => true);
  const onOpenFallback = vi.fn(async () => undefined);
  await using screen = await renderReference({ onOpenPullRequest, onOpenFallback });

  await userEvent.click(screen.getByRole("link"));

  await vi.waitFor(() => expect(onOpenFallback).toHaveBeenCalledWith(referenceUrl));
  expect(onOpenPullRequest).not.toHaveBeenCalled();
});

it("opens the issue link when the panel cannot show the pull request", async () => {
  read.result.mockResolvedValue({ _tag: "Success", value: { url: pullRequestUrl } });
  const onOpenPullRequest = vi.fn(() => false);
  const onOpenFallback = vi.fn(async () => undefined);
  await using screen = await renderReference({ onOpenPullRequest, onOpenFallback });

  await userEvent.click(screen.getByRole("link"));

  await vi.waitFor(() => expect(onOpenFallback).toHaveBeenCalledWith(referenceUrl));
  expect(onOpenPullRequest).toHaveBeenCalledWith(pullRequestUrl);
});
