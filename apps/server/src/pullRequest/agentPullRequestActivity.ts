import type { PullRequestActivity, SourceControlProviderKind } from "@t3tools/contracts";

/**
 * Agents do not see GitLab approvals yet: the read tool and the watch message cannot say that an
 * approval is no longer current, and that wording waits for an eval.
 */
export function agentPullRequestActivity(
  activity: PullRequestActivity,
  provider: SourceControlProviderKind,
): PullRequestActivity {
  return provider === "gitlab"
    ? { ...activity, comments: activity.comments.filter((comment) => comment.kind !== "review") }
    : activity;
}
