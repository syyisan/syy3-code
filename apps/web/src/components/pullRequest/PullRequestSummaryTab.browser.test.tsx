import {
  DEFAULT_CLIENT_SETTINGS,
  SourceControlProviderKind,
  type ClientSettings,
} from "@t3tools/contracts";
import { EnvironmentId, ProjectId, ThreadId, type PullRequestDetailView } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  update: vi.fn(),
  canUpdate: true,
  timestampFormat: "locale" as "locale" | "12-hour" | "24-hour",
  openLink: vi.fn(async () => {}),
}));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.update) as never,
}));
vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  isPreviewAvailableFor: () => true,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((select?: (settings: ClientSettings) => unknown) => {
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      browserLinkTarget: "app" as const,
      timestampFormat: state.timestampFormat,
    };
    return select ? select(settings) : settings;
  }) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      update: {
        ...actual.pullRequestEnvironment.update,
        permissionAtom: () => (state.canUpdate ? allowed : denied),
      },
    },
  };
});

function setup() {
  state.update.mockReset();
  state.update.mockResolvedValue({ _tag: "Success", value: undefined });
  state.canUpdate = true;
  state.timestampFormat = "locale";
}

import "~/index.css";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { act, render as renderUi } from "../../../test/render";
import { PULL_REQUEST_COMMENT_ORDER_STORAGE_KEY } from "./pullRequestDetail.logic";
import { PullRequestSummaryTab } from "./PullRequestSummaryTab";

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Test pull request",
  body: "Original description",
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
  checks: [{ name: "Unit tests", status: "success", description: null, url: null }],
  comments: [],
  commentCount: 0,
  commentsTruncated: false,
  reviewThreads: [],
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  },
};

// The comment filter persists to localStorage, so tests that touch it start and end empty.

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

const tab = (value = detail, activityPending = false, revealUrl?: string) => (
  <PullRequestSummaryTab
    scrollerRef={() => {}}
    revealUrl={revealUrl}
    environmentId={EnvironmentId.make("environment")}
    threadRef={threadRef}
    reference={value}
    detail={value}
    observedAt={value.observedAt}
    activityPending={activityPending}
    activityError={null}
    onRefresh={() => {}}
  />
);

async function render(value = detail) {
  const screen = await renderUi(tab(value));
  const { container } = screen;
  const heading = (title: string) => {
    const section = container.querySelector(`section[aria-label="${title}"]`);
    expect(section, `section ${title}`).not.toBeNull();
    return [...section!.querySelectorAll("button")].find(
      (button) => button.querySelector("span")?.textContent === title,
    )!;
  };
  return Object.assign(screen, {
    click: (title: string) => act(async () => heading(title).click()),
    expanded: (title: string) => heading(title).getAttribute("aria-expanded"),
    visibleText: () => container.innerText,
  });
}

it("keeps an unsaved description when collapsed and reopened, and after a failed save", async () => {
  setup();
  state.update.mockResolvedValue({ _tag: "Failure", cause: new Error("offline") });
  await using screen = await render();
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="Edit description"]')!.click(),
  );
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Unsaved description");
  await screen.click("Description");
  expect(screen.expanded("Description")).toBe("false");
  await screen.click("Description");
  expect(screen.container.querySelector("textarea")!.value).toBe("Unsaved description");

  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(state.update).toHaveBeenCalledTimes(1);
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  expect(screen.container.querySelector("textarea")!.value).toBe("Unsaved description");
});

it("ticks a description checkbox placed after an attachment and edits from the ticked body", async () => {
  setup();
  let finishSave = (_result: unknown) => {};
  state.update.mockReturnValueOnce(new Promise((resolve) => (finishSave = resolve)));
  const body = "Intro\n\nhttps://example.com/shot.png\n\n## Test plan\n- [ ] First\n- [ ] Second";
  const ticked = body.replace("- [ ] Second", "- [x] Second");
  await using screen = await render({ ...detail, body, observedAt: 1 });
  const boxes = () => screen.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect([...boxes()].map((box) => box.disabled)).toEqual([false, false]);

  await userEvent.click(boxes()[1]!);
  expect(state.update).toHaveBeenCalledWith({
    environmentId: "environment",
    input: expect.objectContaining({ number: 1, body: ticked }),
  });
  expect([...boxes()].map((box) => box.checked)).toEqual([false, true]);
  await act(async () => finishSave({ _tag: "Success", value: undefined }));

  // The host has not been read since the save, so the editor starts from the ticked body.
  await act(async () =>
    screen.container.querySelector<HTMLButtonElement>('[aria-label="Edit description"]')!.click(),
  );
  expect(screen.container.querySelector("textarea")!.value).toBe(ticked);
});

it("keeps an unsaved comment when paging to recent conversations and back", async () => {
  setup();
  const comments = Array.from({ length: 11 }, (_, index) => ({
    id: String(index),
    kind: "issue-comment" as const,
    author: detail.author,
    body: `Comment ${index}`,
    createdAt: new Date(Date.UTC(2026, 8, 1, 0, index)).toISOString(),
    url: null,
    path: null,
    reviewState: null,
    canEdit: index === 0,
  }));
  await using screen = await render({ ...detail, comments, commentCount: comments.length });
  const showOlder = () =>
    userEvent.click(screen.getByRole("button", { name: /older conversation/ }));
  const edit = () => userEvent.click(screen.getByRole("button", { name: "Edit comment" }));
  const editor = screen.getByRole("textbox", { name: "Edit comment" });

  await showOlder();
  await edit();
  await userEvent.fill(editor, "Unsaved revision");
  await userEvent.click(screen.getByRole("button", { name: /Show only 10 recent/ }));
  await expect.element(editor).not.toBeInTheDocument();
  await showOlder();
  await expect.element(editor).toHaveValue("Unsaved revision");

  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await edit();
  await expect.element(editor).toHaveValue("Comment 0");
  expect(state.update).not.toHaveBeenCalled();
});

it("keeps another comment editor open when an earlier comment finishes saving", async () => {
  setup();
  const saved = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
  state.update.mockReturnValueOnce(saved.promise);
  const firstComment = {
    id: "comment-1",
    kind: "issue-comment" as const,
    author: detail.author,
    body: "First comment",
    createdAt: "2026-09-01T00:00:00Z",
    url: null,
    path: null,
    reviewState: null,
  };
  const secondComment = {
    ...firstComment,
    id: "comment-2",
    body: "Second comment",
    createdAt: "2026-09-01T00:01:00Z",
  };
  await using screen = await render({
    ...detail,
    comments: [firstComment, secondComment],
    commentCount: 2,
  });
  const editButtonFor = (body: string) => {
    const article = [...screen.container.querySelectorAll("article")].find((node) =>
      node.textContent?.includes(body),
    );
    expect(article, `comment ${body}`).not.toBeUndefined();
    return article!.querySelector<HTMLButtonElement>('[aria-label="Edit comment"]')!;
  };

  await userEvent.click(editButtonFor("First comment"));
  const firstTextarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(firstTextarea);
  await userEvent.type(firstTextarea, "Updated first comment");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());

  await userEvent.click(editButtonFor("Second comment"));
  const secondTextarea = screen.container.querySelector("textarea")!;
  await expect.element(secondTextarea).toHaveValue("Second comment");
  await expect.element(secondTextarea).toBeDisabled();

  await act(async () => saved.resolve(AsyncResult.success(undefined)));
  await expect.element(screen.container.querySelector("textarea")!).toHaveValue("Second comment");
  await expect.element(screen.container.querySelector("textarea")!).toBeEnabled();
});

it("shows placeholders, not zero reviewers and comments, until activity loads", async () => {
  setup();
  await using screen = await renderUi(tab(detail, true));
  expect(screen.container.innerText).toContain("Comments (…)");
  expect(screen.container.innerText).not.toContain("None");

  await screen.rerender(tab(detail));
  expect(screen.container.innerText).toContain("Comments (0)");
  expect(screen.container.innerText).toContain("None");
});

it("leaves description checkboxes read-only without the right to edit it", async () => {
  setup();
  const body = "- [ ] First";
  {
    await using screen = await render({ ...detail, body, viewer: "someone-else" });
    expect(
      screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled,
    ).toBe(true);
  }
  state.canUpdate = false;
  await using screen = await render({ ...detail, body });
  expect(screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(
    true,
  );
});

it("fixes an overview thread as its opening remark, since it has no line to attach", async () => {
  setup();
  const author = { login: "reviewer", name: null, avatarUrl: null };
  const note = { author, createdAt: "2026-09-01T00:00:00Z", url: null };
  const remark = {
    ...note,
    id: "10",
    kind: "review-comment" as const,
    body: "Mention the flag in the README",
    path: null,
    reviewState: null,
  };
  const onFixFinding = vi.fn();
  const value: PullRequestDetailView = {
    ...detail,
    comments: [remark],
    overviewThreads: [
      {
        id: "overview",
        path: null,
        line: null,
        side: "right",
        isResolved: false,
        isOutdated: false,
        comments: [{ ...note, id: "10", body: remark.body }],
      },
    ],
  };
  await using screen = await renderUi(
    <PullRequestSummaryTab
      scrollerRef={() => {}}
      environmentId={EnvironmentId.make("environment")}
      threadRef={null}
      reference={value}
      detail={value}
      observedAt={value.observedAt}
      activityPending={false}
      activityError={null}
      onRefresh={() => {}}
      onFixFinding={onFixFinding}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Fix in a thread" }));
  expect(onFixFinding).toHaveBeenCalledWith({ kind: "comment", comment: remark });
});

it("shows a comment's exact time in the chosen 24-hour clock", async () => {
  setup();
  state.timestampFormat = "24-hour";
  const createdAt = "2026-09-01T17:30:00Z";
  const comment = {
    id: "10",
    kind: "review-comment" as const,
    body: "A remark",
    author: { login: "reviewer", name: null, avatarUrl: null },
    createdAt,
    url: null,
    path: null,
    reviewState: null,
  };
  await using screen = await render({ ...detail, comments: [comment], commentCount: 1 });

  await userEvent.hover(screen.container.querySelector(`time[datetime="${createdAt}"]`)!);
  const expected = new Date(createdAt).toLocaleString(undefined, { hour12: false });
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe(expected),
  );
});

it("keeps the chosen comment order on remount and for other pull requests", async () => {
  setup();
  window.localStorage.removeItem(PULL_REQUEST_COMMENT_ORDER_STORAGE_KEY);
  onTestFinished(() => window.localStorage.removeItem(PULL_REQUEST_COMMENT_ORDER_STORAGE_KEY));
  const comment = (id: string, createdAt: string) => ({
    id,
    kind: "review-comment" as const,
    body: `Remark ${id}`,
    author: { login: "reviewer", name: null, avatarUrl: null },
    createdAt,
    url: null,
    path: null,
    reviewState: null,
  });
  const value = {
    ...detail,
    comments: [comment("10", "2026-09-01T10:00:00Z"), comment("11", "2026-09-02T10:00:00Z")],
    commentCount: 2,
  };
  {
    await using screen = await render(value);
    await userEvent.click(screen.getByRole("button", { name: "Show oldest comments first" }));
    await expect
      .element(screen.getByRole("button", { name: "Show newest comments first" }))
      .toBeVisible();
  }
  // Switching to another right-panel tab unmounts the pull request surface.
  for (const reopened of [value, { ...value, number: 2, url: `${value.url}2` }]) {
    await using screen = await render(reopened);
    await expect
      .element(screen.getByRole("button", { name: "Show newest comments first" }))
      .toBeVisible();
  }
});

let resolvedConversationAttempt = 0;

it("keeps an opened resolved conversation open when the right panel remounts the tab", async () => {
  setup();
  // A fresh pull request per attempt, so a retry does not inherit the remembered open card.
  resolvedConversationAttempt += 1;
  const value: PullRequestDetailView = {
    ...detail,
    url: `https://github.com/owner/repo/pull/resolved-${resolvedConversationAttempt}`,
    reviewThreads: [
      {
        id: "resolved-review",
        path: "README.md",
        line: 1,
        side: "right",
        isResolved: true,
        isOutdated: false,
        comments: [
          {
            id: "review-remark",
            author: { login: "reviewer", name: null, avatarUrl: null },
            body: Array.from({ length: 20 }, (_, index) => `Review paragraph ${index}`).join(
              "\n\n",
            ),
            createdAt: "2026-09-01T00:00:00Z",
            url: null,
          },
        ],
      },
    ],
  };
  localStorage.setItem(
    "t3code:pull-request-comment-filter:v1",
    JSON.stringify({ bots: false, resolved: true }),
  );
  try {
    {
      await using screen = await render(value);
      await userEvent.click(screen.getByRole("button", { name: "Resolved", exact: true }));
      const showFull = screen.getByRole("button", { name: "Show full comment" });
      await expect.element(showFull).toBeInTheDocument();
      const panel = showFull.element().closest('[data-slot="collapsible-panel"]')!;
      // Clicking a button the opening panel still clips scrolls the panel, and the button then
      // moves with the panel's edge, away from the click.
      await vi.waitFor(() => expect(panel.clientHeight).toBe(panel.scrollHeight));
      await userEvent.click(showFull);
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();
    }
    {
      // Switching to another right-panel tab unmounts the pull request surface.
      await using screen = await render(value);
      const resolved = screen.getByRole("button", { name: "Resolved", exact: true });
      await expect.element(resolved).toBeVisible();
      expect(resolved.element().getAttribute("aria-expanded")).toBe("true");
      await expect.element(screen.getByRole("button", { name: "Show less" })).toBeVisible();
      await userEvent.click(resolved);
    }
    await using screen = await render(value);
    const resolved = screen.getByRole("button", { name: "Resolved", exact: true });
    await expect.element(resolved).toBeVisible();
    expect(resolved.element().getAttribute("aria-expanded")).toBe("false");
  } finally {
    localStorage.removeItem("t3code:pull-request-comment-filter:v1");
  }
});

it("keeps a collapsed section closed when the right panel remounts the tab", async () => {
  setup();
  const value: PullRequestDetailView = {
    ...detail,
    url: "https://github.com/owner/repo/pull/section-open-state",
  };
  {
    await using screen = await render(value);
    const description = screen.getByRole("button", { name: "Description", exact: true });
    await userEvent.click(description);
    await expect.element(description).toHaveAttribute("aria-expanded", "false");
  }
  await using screen = await render(value);
  await expect
    .element(screen.getByRole("button", { name: "Description", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});

it("does not replay another pull request's Checks reveal onto a collapsed Checks section", async () => {
  setup();
  const prA: PullRequestDetailView = {
    ...detail,
    number: 1001,
    url: "https://github.com/owner/repo/pull/1001",
  };
  const prB: PullRequestDetailView = {
    ...detail,
    number: 1002,
    url: "https://github.com/owner/repo/pull/1002",
  };
  await using screen = await render(prA);
  const checksButton = () => screen.getByRole("button", { name: "Checks", exact: true });

  await userEvent.click(checksButton());
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "true");
  await userEvent.click(checksButton());
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "false");

  await screen.rerender(tab(prB, false, `${prB.url}/checks`));
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "true");

  await screen.rerender(tab(prA));
  await expect.element(checksButton()).toHaveAttribute("aria-expanded", "false");
});

it("comes back at the scroll position it left when the right panel remounts the tab", async () => {
  setup();
  const body = Array.from({ length: 80 }, (_, index) => `Paragraph ${index}`).join("\n\n");
  const value = { ...detail, body, url: "https://github.com/owner/repo/pull/2" };
  const mount = async (shown = value) => {
    const container = document.createElement("div");
    container.className = "flex h-[300px]";
    const screen = await renderUi(tab(shown), { container });
    const scroller = container.querySelector<HTMLElement>("[data-pull-request-summary-scroll]")!;
    return Object.assign(screen, { scroller });
  };
  {
    await using screen = await mount();
    screen.scroller.scrollTop = 500;
    await vi.waitFor(() => expect(screen.scroller.scrollTop).toBe(500));
    await act(async () => screen.scroller.dispatchEvent(new Event("scroll")));
  }
  // The tab can come back before the content that reached that position has loaded.
  await using screen = await mount({ ...value, body: "Paragraph 0" });
  await screen.rerender(tab(value));
  await vi.waitFor(() => expect(screen.scroller.scrollTop).toBe(500));
  await screen.unmount();
  await using again = await mount();
  expect(again.scroller.scrollTop).toBe(500);
});

it("scrolls from the keyboard after a click inside it", async () => {
  setup();
  const body = Array.from({ length: 80 }, (_, index) => `Paragraph ${index}`).join("\n\n");
  const container = document.createElement("div");
  container.className = "flex h-[300px]";
  await using screen = await renderUi(
    // The panel area takes focus itself, so a click on plain text lands on it unless the tab can.
    <div {...workspaceAreaProps("panel", 4, "Workspace panel")} className="flex min-w-0 flex-1">
      {tab({ ...detail, body })}
    </div>,
    { container },
  );
  const scroller = container.querySelector<HTMLElement>("[data-pull-request-summary-scroll]")!;
  await userEvent.click(screen.getByText("Paragraph 0", { exact: true }));
  await userEvent.keyboard("{PageDown}");
  await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
});

it("opens a comment's author, time and remaining replies where links are set to open", async () => {
  setup();
  state.openLink.mockClear();
  const commentUrl = "https://github.com/owner/repo/pull/1#discussion_r1";
  await using screen = await render({
    ...detail,
    reviewThreads: [
      {
        id: "thread",
        path: "a.ts",
        line: 3,
        side: "right",
        isResolved: false,
        isOutdated: false,
        commentCount: 3,
        comments: [
          {
            id: "comment",
            body: "Please rename this",
            author: { login: "reviewer", name: null, avatarUrl: null },
            createdAt: "2026-09-01T00:00:00Z",
            url: commentUrl,
          },
        ],
      },
    ],
  });
  await userEvent.click(screen.getByRole("link", { name: "Open reviewer's profile" }));
  await userEvent.click(screen.getByRole("link", { name: "View on host" }));
  await act(async () => screen.container.querySelector<HTMLElement>("a time")!.click());
  expect(state.openLink.mock.calls.map(([url]: unknown[]) => url)).toEqual([
    "https://github.com/reviewer",
    commentUrl,
    commentUrl,
  ]);
});
