import type { PullRequestActivity, SourceControlProviderKind } from "@t3tools/contracts";

/**
 * Agents do not see GitLab approvals yet: the read tool and the watch message cannot say that an
 * approval is no longer current, and that wording waits for an eval.
 */
export function agentPullRequestActivity<Activity extends PullRequestActivity>(
  activity: Activity,
  provider: SourceControlProviderKind,
): Activity {
  return provider === "gitlab"
    ? { ...activity, comments: activity.comments.filter((comment) => comment.kind !== "review") }
    : activity;
}
