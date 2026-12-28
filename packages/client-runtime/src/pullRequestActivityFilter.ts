import type { PullRequestComment, SourceControlProviderKind } from "@t3tools/contracts";

// GitLab records withdrawal as a separate event. Hiding it leaves the earlier approval visible.
export function isGitLabApprovalWithdrawal(
  comment: PullRequestComment,
  provider: SourceControlProviderKind | undefined,
) {
  return provider === "gitlab" && comment.kind === "review" && comment.reviewState === "DISMISSED";
}

export function matchesPullRequestCommentFilter(
  comment: PullRequestComment,
  filter: { readonly bots: boolean; readonly resolved: boolean },
  provider: SourceControlProviderKind | undefined,
) {
  if (isGitLabApprovalWithdrawal(comment, provider)) return true;
  const state = comment.reviewState?.trim().toUpperCase().replaceAll("-", "_");
  if (!filter.resolved && state === "DISMISSED") return false;
  return (
    filter.bots ||
    comment.author?.isBot !== true ||
    state === "APPROVED" ||
    state === "CHANGES_REQUESTED"
  );
}
