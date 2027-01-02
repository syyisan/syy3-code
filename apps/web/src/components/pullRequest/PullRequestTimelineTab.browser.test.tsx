import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestDetailView,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const { openLink, useOpenLink } = vi.hoisted(() => {
  const openLink = vi.fn(async () => {});
  return { openLink, useOpenLink: vi.fn((_threadRef: unknown) => openLink) };
});
vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink }));

import { render } from "../../../test/render";
import "../../index.css";
import { PullRequestTimelineTab } from "./PullRequestTimelineTab";

const COMMITS = 2000;

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Huge pull request",
  body: "",
  url: "https://github.com/owner/repo/pull/1",
  author: { login: "author", name: null, avatarUrl: null },
  viewer: "author",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  baseBranch: "main",
  createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-01T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: Array.from({ length: COMMITS }, (_, index) => ({
    oid: `${index.toString(16).padStart(7, "0")}${"0".repeat(33)}`,
    messageHeadline: `Commit number ${index}`,
    committedDate: new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString(),
  })),
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: false, comment: false },
  },
  viewerPermissions: {
    actions: [],
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

it("mounts only the timeline rows near the viewport of a huge pull request", async () => {
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={detail}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await expect.element(screen.getByText("Commit number 0")).toBeVisible();
  const mounted = screen.container.querySelectorAll("button").length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(COMMITS / 10);
});

it.each(["review", "issue-comment", "resolved-reply"] as const)(
  "reveals a linked %s below the virtual viewport",
  async (kind) => {
    const url = `${detail.url}#${kind === "review" ? "pullrequestreview-123" : kind === "issue-comment" ? "issuecomment-123" : "discussion_r123"}`;
    const linkedDetail: PullRequestDetailView = {
      ...detail,
      comments:
        kind === "resolved-reply"
          ? []
          : [
              {
                id: "linked",
                kind,
                author: detail.author,
                body: "Linked reply",
                createdAt: "2026-10-01T00:00:00Z",
                url,
                path: null,
                reviewState: kind === "review" ? "CHANGES_REQUESTED" : null,
              },
            ],
      reviewThreads:
        kind !== "resolved-reply"
          ? []
          : [
              {
                id: "thread",
                path: "src/test.ts",
                line: 5,
                side: "right",
                isResolved: true,
                isOutdated: false,
                comments: [
                  {
                    id: "root",
                    author: detail.author,
                    body: "Root comment",
                    createdAt: "2026-10-01T00:00:00Z",
                    url: `${detail.url}#discussion_r122`,
                  },
                  {
                    id: "reply",
                    author: detail.author,
                    body: "Linked reply",
                    createdAt: "2026-10-01T00:01:00Z",
                    url,
                  },
                ],
              },
            ],
    };
    const settled = vi.fn();
    await using screen = await render(
      <div style={{ height: 600 }}>
        <PullRequestTimelineTab
          scrollerRef={() => {}}
          detail={linkedDetail}
          environmentId={EnvironmentId.make("environment")}
          reference={detail}
          order="oldest"
          onOpenCommit={() => {}}
          onRefresh={() => {}}
          revealUrl={url}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(url));
    const target = screen.container.querySelector("[data-pr-link-target=true]");
    expect(target?.textContent).toContain("Linked reply");
    expect(document.activeElement).toBe(target);
    await screen.rerender(
      <div style={{ height: 600 }}>
        <PullRequestTimelineTab
          scrollerRef={() => {}}
          detail={linkedDetail}
          environmentId={EnvironmentId.make("environment")}
          reference={detail}
          order="oldest"
          onOpenCommit={() => {}}
          onRefresh={() => {}}
          onRevealSettled={settled}
        />
      </div>,
    );
    await expect.element(screen.getByText("Linked reply", { exact: true })).toBeVisible();
  },
);

it("marks a GitLab approval that no longer counts, and keeps its withdrawal", async () => {
  const verdict = (
    id: string,
    login: string,
    reviewState: string,
    approvalConfirmed?: boolean,
  ) => ({
    id,
    kind: "review" as const,
    author: { login, name: null, avatarUrl: null },
    body: "",
    createdAt: `2026-10-01T00:00:0${id}Z`,
    url: null,
    path: null,
    reviewState,
    ...(approvalConfirmed === undefined ? {} : { approvalConfirmed }),
  });
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={{
          ...detail,
          provider: SourceControlProviderKind.make("gitlab"),
          commits: [],
          comments: [
            verdict("1", "ada", "APPROVED", false),
            verdict("2", "ada", "DISMISSED"),
            verdict("3", "grace", "APPROVED", true),
          ],
        }}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await expect.element(screen.getByText("Previously approved")).toBeVisible();
  await expect.element(screen.getByText("Approved", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Review dismissed", { exact: true })).toBeVisible();
});

it("gives each comment and review a heading for screen reader navigation", async () => {
  const commented: PullRequestDetailView = {
    ...detail,
    commits: [],
    comments: [
      {
        id: "review",
        kind: "review",
        author: { login: "bob", name: null, avatarUrl: null },
        body: "Looks good",
        createdAt: "2026-10-01T00:00:00Z",
        url: `${detail.url}#pullrequestreview-1`,
        path: null,
        reviewState: "APPROVED",
      },
      {
        id: "comment",
        kind: "issue-comment",
        author: { login: "alice", name: null, avatarUrl: null },
        body: "One question",
        createdAt: "2026-10-01T00:01:00Z",
        url: `${detail.url}#issuecomment-2`,
        path: null,
        reviewState: null,
      },
    ],
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={commented}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await expect.element(screen.getByRole("heading", { name: /bob approved/i })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /1 comment/ }));
  await expect.element(screen.getByText("One question", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: /alice commented/ })).toBeVisible();
});

it("comes back at the scroll position it left when remounted, as after a thread switch", async () => {
  const timeline = (scrollerRef: (node: HTMLElement | null) => void) => (
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={scrollerRef}
        detail={detail}
        // Its own environment: positions persist per pull request for the session.
        environmentId={EnvironmentId.make("remount-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>
  );
  {
    let scroller: HTMLElement | null = null;
    await using screen = await render(timeline((node) => (scroller = node ?? scroller)));
    await expect.element(screen.getByText("Commit number 0")).toBeVisible();
    scroller!.scrollTop = 4000;
    scroller!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(scroller!.scrollTop).toBe(4000));
  }

  let remounted: HTMLElement | null = null;
  await using screen = await render(timeline((node) => (remounted = node ?? remounted)));
  await expect.element(screen.getByText(/Commit number/).first()).toBeVisible();
  await vi.waitFor(() => expect(remounted!.scrollTop).toBe(4000));
});

it("comes back with an opened conversation still open when remounted, as after a thread switch", async () => {
  const comments = Array.from({ length: 15 }, (_, index) => ({
    id: `${index}`,
    kind: "issue-comment" as const,
    author: { login: "teammate", name: null, avatarUrl: null },
    body: `Note ${index}`,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
    url: `${detail.url}#issuecomment-${index}`,
    path: null,
    reviewState: null,
  }));
  const view = { ...detail, commits: [], comments, commentCount: comments.length };
  const timeline = (scrollerRef: (node: HTMLElement | null) => void) => (
    <div style={{ height: 300 }}>
      <PullRequestTimelineTab
        scrollerRef={scrollerRef}
        detail={view}
        // Its own environment: positions persist per pull request for the session.
        environmentId={EnvironmentId.make("disclosure-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>
  );
  {
    let scroller: HTMLElement | null = null;
    await using screen = await render(timeline((node) => (scroller = node ?? scroller)));
    await screen.getByText("15 comments", { exact: true }).click();
    await expect.element(screen.getByText("Note 14", { exact: true })).toBeInTheDocument();
    // The list measures the opened group after it renders.
    await vi.waitFor(() => expect(scroller!.scrollHeight).toBeGreaterThan(600));
    scroller!.scrollTop = 122;
    scroller!.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(scroller!.scrollTop).toBe(122));
  }

  let remounted: HTMLElement | null = null;
  await using screen = await render(timeline((node) => (remounted = node ?? remounted)));
  await expect.element(screen.getByText("Note 14", { exact: true })).toBeInTheDocument();
  await vi.waitFor(() => expect(remounted!.scrollTop).toBe(122));
});

it("opens a linked conversation the user closed before the remount, as after a thread switch", async () => {
  const comments = ["first", "second"].map((body, index) => ({
    id: `${index}`,
    kind: "issue-comment" as const,
    author: { login: "teammate", name: null, avatarUrl: null },
    body,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
    url: `${detail.url}#issuecomment-${index}`,
    path: null,
    reviewState: null,
  }));
  const reviewThreads = [
    {
      id: "thread",
      path: "a.ts",
      line: 1,
      isResolved: false,
      isOutdated: false,
      comments: [
        {
          id: "review",
          kind: "review-comment" as const,
          author: { login: "teammate", name: null, avatarUrl: null },
          body: "Inline note",
          createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString(),
          url: `${detail.url}#discussion_r9`,
          path: "a.ts",
          reviewState: null,
        },
      ],
    },
  ];
  const view = {
    ...detail,
    commits: [],
    comments,
    commentCount: 2,
    reviewThreads,
  } as unknown as PullRequestDetailView;
  const timeline = (revealUrl: string) => (
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        revealUrl={revealUrl}
        scrollerRef={() => {}}
        detail={view}
        environmentId={EnvironmentId.make("linked-disclosure-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>
  );
  for (const { anchor, toggle } of [
    { anchor: "issuecomment-1", toggle: /2 comments/ },
    { anchor: "discussion_r9", toggle: /a\.ts/ },
  ]) {
    {
      await using screen = await render(timeline(`${detail.url}#${anchor}`));
      const button = screen.getByRole("button", { name: toggle }).first();
      await expect.element(button).toHaveAttribute("aria-expanded", "true");
      await button.click();
      await expect.element(button).toHaveAttribute("aria-expanded", "false");
    }
    await using screen = await render(timeline(`${detail.url}#${anchor}`));
    await expect
      .element(screen.getByRole("button", { name: toggle }).first())
      .toHaveAttribute("aria-expanded", "true");
  }
});

it("closes while it is still scrolling to a linked comment", async () => {
  const comments = Array.from({ length: 40 }, (_, index) => ({
    id: `${index}`,
    kind: "review" as const,
    author: { login: `teammate-${index}`, name: null, avatarUrl: null },
    body: `Review ${index}`,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString(),
    url: `${detail.url}#pullrequestreview-${index}`,
    path: null,
    reviewState: "approved" as const,
  }));
  function ClosesOnceRevealing() {
    const [open, setOpen] = useState(true);
    // Runs after the timeline's own effect has started the scroll.
    useEffect(() => setOpen(false), []);
    return (
      <div style={{ height: 600 }}>
        {open ? (
          <PullRequestTimelineTab
            revealUrl={`${detail.url}#pullrequestreview-39`}
            scrollerRef={() => {}}
            detail={{ ...detail, commits: [], comments, commentCount: 40 }}
            environmentId={EnvironmentId.make("closing-environment")}
            reference={detail}
            order="oldest"
            onOpenCommit={() => {}}
            onRefresh={() => {}}
          />
        ) : (
          "Closed"
        )}
      </div>
    );
  }
  const rejected = vi.fn((event: PromiseRejectionEvent) => event.preventDefault());
  window.addEventListener("unhandledrejection", rejected);
  try {
    await using screen = await render(<ClosesOnceRevealing />);
    await expect.element(screen.getByText("Closed", { exact: true })).toBeVisible();
    expect(rejected).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("unhandledrejection", rejected);
  }
});

it("keeps an unsaved comment edit when a new comment arrives on refresh", async () => {
  const comment = (id: string, login: string, body: string, createdAt: string) => ({
    id,
    kind: "issue-comment" as const,
    author: { login, name: null, avatarUrl: null },
    body,
    createdAt,
    url: `${detail.url}#issuecomment-${id}`,
    path: null,
    reviewState: null,
  });
  const mine = comment("1", "author", "Original words", "2026-10-01T00:00:00Z");
  const conversation = (comments: PullRequestDetailView["comments"]): PullRequestDetailView => ({
    ...detail,
    commits: [],
    comments,
    commentCount: comments.length,
    capabilities: { ...detail.capabilities, edit: { changeRequest: false, comment: true } },
  });
  const timeline = (view: PullRequestDetailView) => (
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={view}
        environmentId={EnvironmentId.make("environment")}
        reference={detail}
        order="newest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>
  );
  await using screen = await render(timeline(conversation([mine])));
  await screen.getByText("1 comment", { exact: true }).click();
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = () => screen.getByRole("textbox", { name: "Edit comment" });
  await input().fill("Unsaved words");

  await screen.rerender(
    timeline(
      conversation([mine, comment("2", "teammate", "A new comment", "2026-10-01T00:05:00Z")]),
    ),
  );

  await expect.element(screen.getByText("2 comments", { exact: true })).toBeVisible();
  await expect.element(input()).toHaveValue("Unsaved words");
});

it("opens an activity's host page through the link-target setting", async () => {
  const url = `${detail.url}#pullrequestreview-1`;
  const threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={{
          ...detail,
          commits: [],
          comments: [
            {
              id: "review",
              kind: "review",
              author: { login: "bob", name: null, avatarUrl: null },
              body: "Looks good",
              createdAt: "2026-10-01T00:00:00Z",
              url,
              path: null,
              reviewState: "APPROVED",
            },
          ],
        }}
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Open activity on host" }));
  expect(useOpenLink).toHaveBeenCalledWith(threadRef);
  expect(openLink).toHaveBeenCalledWith(url, {
    event: expect.objectContaining({ metaKey: false, ctrlKey: false }),
  });
});

it("keeps an unsaved comment edit when its row scrolls out of view or its group folds", async () => {
  const view: PullRequestDetailView = {
    ...detail,
    comments: [
      {
        id: "mine",
        kind: "issue-comment",
        author: detail.author,
        body: "Original words",
        createdAt: "2026-08-31T00:00:00Z",
        url: `${detail.url}#issuecomment-1`,
        path: null,
        reviewState: null,
      },
    ],
    commentCount: 1,
    capabilities: { ...detail.capabilities, edit: { changeRequest: false, comment: true } },
  };
  let scroller: HTMLElement | null = null;
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={(node) => (scroller = node ?? scroller)}
        detail={view}
        environmentId={EnvironmentId.make("edit-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await screen.getByText("1 comment", { exact: true }).click();
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = screen.getByRole("textbox", { name: "Edit comment" });
  await input.fill("Unsaved words");
  // The list already keeps the focused row mounted; focus leaves with a click elsewhere.
  await screen.getByText("Pull request opened", { exact: true }).click();

  scroller!.scrollTop = 20_000;
  await expect
    .element(screen.getByText("Commit number 0", { exact: true }))
    .not.toBeInTheDocument();
  scroller!.scrollTop = 0;

  await expect.element(input).toHaveValue("Unsaved words");

  await screen.getByText("1 comment", { exact: true }).click();
  await expect.element(input).not.toBeInTheDocument();
  await screen.getByText("1 comment", { exact: true }).click();
  await expect.element(input).toHaveValue("Unsaved words");
});

it("keeps an unsaved reply edit when its review thread folds", async () => {
  const view: PullRequestDetailView = {
    ...detail,
    commits: [],
    reviewThreads: [
      {
        id: "thread",
        path: "src/test.ts",
        line: 5,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: ["root", "reply"].map((id, index) => ({
          id,
          author: { login: index === 0 ? "teammate" : "author", name: null, avatarUrl: null },
          body: `Original ${id}`,
          createdAt: `2026-10-01T00:0${index}:00Z`,
          url: `${detail.url}#discussion_${id}`,
        })),
      },
    ],
    capabilities: { ...detail.capabilities, edit: { changeRequest: false, comment: true } },
  };
  await using screen = await render(
    <div style={{ height: 600 }}>
      <PullRequestTimelineTab
        scrollerRef={() => {}}
        detail={view}
        environmentId={EnvironmentId.make("thread-edit-environment")}
        reference={detail}
        order="oldest"
        onOpenCommit={() => {}}
        onRefresh={() => {}}
      />
    </div>,
  );
  await screen.getByRole("button", { name: "Edit comment", exact: true }).click();
  const input = screen.getByRole("textbox", { name: "Edit comment" });
  await input.fill("Unsaved reply");
  const fold = screen.getByRole("button", { name: /src\/test\.ts:5/ });
  await fold.click();
  await expect.element(input).not.toBeInTheDocument();
  await fold.click();
  await expect.element(input).toHaveValue("Unsaved reply");
});
