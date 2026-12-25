import { describe, expect, it } from "vite-plus/test";
import {
  IsoDateTime,
  SourceControlProviderKind,
  type PullRequestActor,
  type PullRequestComment,
} from "@t3tools/contracts";
import { matchesPullRequestCommentFilter } from "./pullRequestActivityFilter.ts";

const human: PullRequestActor = { login: "reader", name: null, avatarUrl: null };
const bot: PullRequestActor = { ...human, login: "reviewer[bot]", isBot: true };
const review = (id: string, author: PullRequestActor, reviewState: string): PullRequestComment => ({
  id,
  author,
  reviewState,
  kind: "review",
  body: "",
  createdAt: IsoDateTime.make("2026-10-11T00:00:00.000Z"),
  url: null,
  path: null,
});

describe("matchesPullRequestCommentFilter", () => {
  it("keeps bot verdicts and GitLab withdrawals under the default filters", () => {
    const comments = [
      review("approved", bot, "APPROVED"),
      review("changes", bot, "CHANGES_REQUESTED"),
      review("commented", bot, "COMMENTED"),
      review("withdrawn", bot, "DISMISSED"),
      review("human", human, "DISMISSED"),
    ];
    const visible = (provider: string) =>
      comments
        .filter((comment) =>
          matchesPullRequestCommentFilter(
            comment,
            { bots: false, resolved: false },
            SourceControlProviderKind.make(provider),
          ),
        )
        .map((comment) => comment.id);
    expect(visible("github")).toEqual(["approved", "changes"]);
    expect(visible("gitlab")).toEqual(["approved", "changes", "withdrawn", "human"]);
  });
});
