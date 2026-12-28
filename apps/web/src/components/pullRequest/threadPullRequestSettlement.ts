import type { EnvironmentId, ThreadPullRequestLink } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  settlingThreadPullRequests,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg } from "gt-react";

import { useServerConfigs } from "~/state/entities";

export type ThreadPullRequestSettlement = "own" | "review" | "reference";

export const THREAD_PULL_REQUEST_SETTLEMENT_LABELS: Record<ThreadPullRequestSettlement, string> = {
  own: msg("Merging this can settle the thread"),
  review: msg("Linked for review. Merging this can settle the thread"),
  reference: msg("Linked for reference. Merging this does not settle the thread"),
};

/** What merging each linked pull request does to its thread, or null when no merge settles it. */
export function useThreadPullRequestSettlement(
  environmentId: EnvironmentId,
  thread: Pick<
    EnvironmentThreadShell,
    "projectId" | "pullRequests" | "branchPullRequest" | "autoSettleDisabledAt"
  > | null,
): (link: ThreadPullRequestLink) => ThreadPullRequestSettlement | null {
  const settings = useServerConfigs().get(environmentId)?.settings;
  if (
    thread === null ||
    settings === undefined ||
    thread.autoSettleDisabledAt != null ||
    !resolveProjectSettings(settings, thread.projectId).settings.sidebarAutoSettleOnMerge
  ) {
    return () => null;
  }
  const settling = new Set(settlingThreadPullRequests(thread).map(threadPullRequestKeyOf));
  return (link) =>
    !settling.has(threadPullRequestKeyOf(link))
      ? "reference"
      : link.reviewTarget === true
        ? "review"
        : "own";
}
