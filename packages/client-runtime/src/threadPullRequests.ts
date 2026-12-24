import { makeThreadPullRequests } from "@t3tools/source-control-core/shared/threadPullRequests";

import { sourceControlClients } from "./sourceControlClients.ts";

export {
  threadPullRequestSearchTerms,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";
export {
  pullRequestListLines,
  type PullRequestListLine,
  type ThreadCurrentPullRequest,
  type ThreadPullRequestBadge,
  type ThreadPullRequestChain,
} from "@t3tools/source-control-core/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadCurrentPullRequest,
  resolveThreadCurrentPullRequestLink,
  resolveThreadPullRequestChains,
  resolveThreadPullRequestBadge,
  threadPullRequestsOf,
  isThreadPullRequestDismissed,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlClients);

type ProjectThread = Parameters<typeof threadPullRequestsOf>[0] & { readonly projectId: string };

const linkedKeysByThreads = new WeakMap<object, ReadonlySet<string>>();
const branchPullRequestKeys = new WeakMap<object, string | null>();

/**
 * Threads in a project's own checkout all sit on its branch, so each finds the branch's open pull
 * request. Once one of them links it (stack layers are derived), the others leave it to that thread.
 */
export function isBranchPullRequestLinkedElsewhere(
  threads: ReadonlyArray<ProjectThread>,
  thread: ProjectThread & { readonly worktreePath: string | null },
  pr: { readonly url: string; readonly number: number },
): boolean {
  let linked = linkedKeysByThreads.get(threads);
  if (linked === undefined) {
    const keys = new Set<string>();
    for (const other of threads) {
      for (const link of threadPullRequestsOf(other)) {
        if (link.source === "stack" || link.source === "stack-dismissed") continue;
        keys.add(`${other.projectId}#${link.number}`);
        keys.add(`${other.projectId} ${threadPullRequestKeyOf(link)}`);
      }
    }
    linkedKeysByThreads.set(threads, (linked = keys));
  }
  // The number alone rules out most branch pull requests without parsing their URLs.
  if (thread.worktreePath !== null || !linked.has(`${thread.projectId}#${pr.number}`)) return false;
  let key = branchPullRequestKeys.get(pr);
  if (key === undefined) {
    const parsed = sourceControlClients.parseChangeRequestUrl(pr.url)?.link;
    branchPullRequestKeys.set(pr, (key = parsed ? threadPullRequestKeyOf(parsed) : null));
  }
  return (
    key !== null &&
    linked.has(`${thread.projectId} ${key}`) &&
    !threadPullRequestsOf(thread).some((link) => threadPullRequestKeyOf(link) === key)
  );
}
