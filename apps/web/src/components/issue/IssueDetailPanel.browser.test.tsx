import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type IssueDetail } from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";

const detail = vi.hoisted(() => ({
  tracker: "github",
  host: "github.com",
  scope: "owner/repo",
  key: "7",
  displayKey: "#7",
  title: "Something is broken",
  url: "https://github.com/owner/repo/issues/7",
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: "project-1",
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: false,
    edit: true,
    comment: false,
    labels: false,
    assignees: false,
    reactions: false,
    templates: false,
    linkedPullRequests: false,
    events: false,
    search: false,
  },
  viewerPermissions: {
    setState: false,
    comment: false,
    edit: true,
    labels: false,
    assignees: false,
  },
  states: [],
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
})) as unknown as IssueDetail;

const state = vi.hoisted(() => ({
  openLink: vi.fn(async (_url: string) => {}),
  comment: vi.fn(async (_value: unknown) => AsyncResult.success(undefined)),
  update: vi.fn(async (_value: unknown): Promise<AsyncResult.AsyncResult<void, string>> =>
    AsyncResult.success(undefined),
  ),
}));

vi.mock(import("~/browser/useOpenLink"), () => ({ useOpenLink: () => state.openLink }));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: ((command, options) =>
      command.label === issueEnvironment.update.label
        ? state.update
        : command.label === issueEnvironment.comment.label
          ? state.comment
          : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
  };
});
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  isPreviewAvailableFor: () => true,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/issues"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const actual = await original();
  const detailAtom = Atom.make(AsyncResult.success(detail));
  const failedAtom = Atom.make(
    AsyncResult.failure(Cause.fail("This tracker has no working credentials.")),
  );
  const loadingAtom = Atom.make(AsyncResult.initial(true));
  const allowed = Atom.make(true);
  return {
    ...actual,
    issueEnvironment: {
      ...actual.issueEnvironment,
      detail: (({ input }: { input: { key: string } }) =>
        input.key === "404"
          ? failedAtom
          : input.key === "loading"
            ? loadingAtom
            : detailAtom) as never,
      comment: { ...actual.issueEnvironment.comment, permissionAtom: () => allowed },
    },
  };
});

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { issueEnvironment } from "~/state/issues";
import { RightPanelSheet } from "../RightPanelSheet";
import { IssueDetailPanel } from "./IssueDetailPanel";
import { IssueCommentComposer } from "./IssueCommentComposer";

const reference = {
  projectId: "project-1" as never,
  tracker: "github" as never,
  scope: "owner/repo",
  key: "7",
};

function setComments(comments: IssueDetail["comments"]) {
  state.openLink.mockClear();
  (detail as { comments: unknown }).comments = comments;
}

describe("IssueDetailPanel", () => {
  it("opens the issue number through the configured link handler", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const link = screen.getByRole("link", { name: "Open #7 on GitHub" });
    await act(() => (link.element() as HTMLAnchorElement).click());
    expect(state.openLink).toHaveBeenCalledWith(
      link.element().getAttribute("href"),
      expect.objectContaining({ event: expect.anything() }),
    );
  });

  it("follows Open links in for related pull requests, events and the loading issue", async () => {
    setComments([]);
    const pullUrl = "https://github.com/owner/repo/pull/8";
    const sourceUrl = "https://github.com/owner/repo/issues/9";
    const original = { ...detail };
    Object.assign(detail, {
      linkedPullRequests: [
        {
          repository: "owner/repo",
          number: 8,
          title: "Fix it",
          url: pullUrl,
          state: "open",
          isDraft: false,
          closesIssue: true,
        },
      ],
      events: [
        {
          id: "event-1",
          kind: "referenced",
          actor: null,
          createdAt: "2026-01-02T00:00:00.000Z",
          detail: "#9",
          reference: { kind: "issue", repository: "owner/repo", number: 9, url: sourceUrl },
        },
      ],
    });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: "app" });
    using _restore = {
      [Symbol.dispose]: () => {
        Object.assign(detail, original);
        __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
      },
    };
    const threadRef = { environmentId: "env-1", threadId: "thread-1" } as never;
    await using screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={reference}
        threadRef={threadRef}
      />,
    );
    const click = (name: string | RegExp) =>
      act(() => (screen.getByRole("link", { name }).element() as HTMLAnchorElement).click());

    await click(/Fix it/);
    await click("#9");
    await screen.rerender(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, key: "loading" }}
        threadRef={threadRef}
        listEntry={detail as never}
      />,
    );
    await click("Open on GitHub");
    expect(state.openLink.mock.calls.map(([url]) => url)).toEqual([pullUrl, sourceUrl, detail.url]);

    state.openLink.mockClear();
    const onSelectPullRequest = vi.fn();
    await screen.rerender(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={reference}
        threadRef={threadRef}
        onSelectPullRequest={onSelectPullRequest}
      />,
    );
    await screen.getByRole("button", { name: /Fix it/ }).click();
    expect(onSelectPullRequest).toHaveBeenCalledOnce();
    expect(state.openLink).not.toHaveBeenCalled();
  });

  it("keeps the age of a comment current while the panel stays open", async () => {
    const createdAt = "2026-10-01T00:00:00.000Z";
    using _timers = fakeTimers({ now: Date.parse(createdAt) + 60_000 });
    setComments([
      {
        id: "1",
        body: "Still broken",
        createdAt,
        updatedAt: null,
        author: null,
        url: null,
      } as unknown as IssueDetail["comments"][number],
    ]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const article = () => screen.container.textContent;
    expect(article()).toContain("1m ago");
    await act(() => vi.advanceTimersByTime(4 * 60_000));
    expect(article()).toContain("5m ago");
    expect(article()).not.toContain("1m ago");
  });

  it("puts the description before the labels and assignees", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const description = screen.getByRole("button", { name: "Edit description" });
    await expect.element(description).toBeInTheDocument();
    for (const label of ["Labels", "Assignees"]) {
      const row = screen.getByText(label, { exact: true }).element();
      expect(description.element().compareDocumentPosition(row)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }
  });

  it("Escape cancels the title edit without closing the right panel sheet", async () => {
    setComments([]);
    const onCloseSheet = vi.fn();
    await using _screen = await render(
      <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RightPanelSheet>,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    await act(() => (editTitleButton.element() as HTMLElement).click());
    const input = page.getByRole("textbox", { name: "Issue title" });
    await expect.element(input).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(editTitleButton).toHaveFocus();
    expect(onCloseSheet).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onCloseSheet).toHaveBeenCalledTimes(1));
  });

  it("keeps the title draft when Escape dismisses IME candidates", async () => {
    setComments([]);
    const onCloseSheet = vi.fn();
    await using _screen = await render(
      <RightPanelSheet open animationDurationMs={0} onClose={onCloseSheet}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RightPanelSheet>,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    await act(() => (editTitleButton.element() as HTMLElement).click());
    const input = page.getByRole("textbox", { name: "Issue title" });
    await input.fill("Draft title");

    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      const escape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        ...composing,
      });
      await act(() => input.element().dispatchEvent(escape));
      expect(onCloseSheet).not.toHaveBeenCalled();
      await expect.element(input).toHaveValue("Draft title");
      expect(escape.defaultPrevented).toBe(false);
    }
    await userEvent.keyboard("{Escape}");
    await expect.element(input).not.toBeInTheDocument();
    expect(onCloseSheet).not.toHaveBeenCalled();
  });

  it("expands a collapsed description when editing starts", async () => {
    setComments([]);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const section = page.getByRole("button", { name: "Description", exact: true });
    await userEvent.click(section);
    await expect.element(section).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(page.getByRole("button", { name: "Edit description" }));
    await expect.element(section).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByRole("textbox", { name: "Description" })).toBeVisible();
  });

  it("returns focus to Edit title after submitting the title", async () => {
    setComments([]);
    state.update.mockClear();
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const editTitleButton = page.getByRole("button", { name: "Edit title" });
    const input = page.getByRole("textbox", { name: "Issue title" });
    for (const title of [null, "", "Renamed issue"]) {
      await act(() => (editTitleButton.element() as HTMLElement).click());
      await expect.element(input).toHaveFocus();
      if (title !== null) {
        await userEvent.clear(input);
        if (title) await userEvent.type(input, title);
      }
      await userEvent.keyboard("{Enter}");
      await expect.element(input).not.toBeInTheDocument();
      await expect.element(editTitleButton).toHaveFocus();
    }
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.update).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ title: "Renamed issue" }) }),
    );
  });

  it("leaves focus and a newly opened editor alone when the title finishes saving", async () => {
    setComments([]);
    const saved = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
    state.update.mockClear().mockImplementationOnce(() => saved.promise);
    await using _screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const input = page.getByRole("textbox", { name: "Issue title" });
    const editDescriptionButton = page.getByRole("button", { name: "Edit description" });
    await act(() =>
      (page.getByRole("button", { name: "Edit title" }).element() as HTMLElement).click(),
    );
    await userEvent.clear(input);
    await userEvent.type(input, "Renamed issue");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(state.update).toHaveBeenCalledOnce());
    await act(() => (editDescriptionButton.element() as HTMLElement).focus());

    await act(async () => saved.resolve(AsyncResult.success(undefined)));
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(editDescriptionButton).toHaveFocus();

    // An editor opened after the save was sent stays open and keeps focus.
    const savedAgain = Promise.withResolvers<AsyncResult.AsyncResult<void, string>>();
    state.update.mockImplementationOnce(() => savedAgain.promise);
    await userEvent.click(page.getByRole("button", { name: "Edit title" }));
    await userEvent.type(input, " again{Enter}");
    await userEvent.click(editDescriptionButton);
    const description = page.getByRole("textbox", { name: "Description" });
    await userEvent.type(description, "Steps");
    await expect.element(input).toBeDisabled();
    await act(async () => savedAgain.resolve(AsyncResult.success(undefined)));
    await expect.element(input).not.toBeInTheDocument();
    await expect.element(description).toHaveFocus();
    await expect.element(description).toHaveValue("Steps");
  });

  it("keeps a typed description while the title is edited and saved", async () => {
    setComments([]);
    const registry = AtomRegistry.make();
    // Linear puts the title in the issue's URL, so the refresh after a save changes both.
    state.update.mockClear().mockImplementationOnce(async () => {
      const refreshed = {
        ...detail,
        title: "Something is broken again",
        url: `${detail.url}/again`,
      };
      const detailAtom = issueEnvironment.detail({
        environmentId: EnvironmentId.make("env-1"),
        input: reference,
      });
      registry.set(detailAtom as never, AsyncResult.success(refreshed) as never);
      return AsyncResult.success(undefined);
    });
    await using _screen = await render(
      <RegistryContext value={registry}>
        <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />
      </RegistryContext>,
    );
    const title = page.getByRole("textbox", { name: "Issue title" });
    const description = page.getByRole("textbox", { name: "Description" });
    await userEvent.click(page.getByRole("button", { name: "Edit description" }));
    await userEvent.type(description, "Steps to reproduce");

    await userEvent.click(page.getByRole("button", { name: "Edit title" }));
    await expect.element(description).toHaveValue("Steps to reproduce");

    await userEvent.type(title, " again{Enter}");
    await expect.element(title).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("heading", { name: "Something is broken again" }))
      .toBeVisible();
    await expect.element(description).toHaveValue("Steps to reproduce");
  });

  it("returns focus to Edit description when cancelling the description edit", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const editDescriptionButton = screen.getByRole("button", { name: "Edit description" });
    await editDescriptionButton.click();
    const editor = screen.getByRole("textbox", { name: "Description" });
    await expect.element(editor).toHaveFocus();

    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).not.toBeInTheDocument();
    await expect.element(editDescriptionButton).toHaveFocus();
  });

  it("offers the issue on GitHub when it fails to load", async () => {
    await using _screen = await render(
      <IssueDetailPanel
        environmentId={"env-1" as never}
        reference={{ ...reference, host: "github.com", key: "404" }}
        url="https://github.com/owner/repo/issues/404#issuecomment-1"
      />,
    );
    await expect.element(page.getByText("Could not load this issue")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "Open on GitHub" }))
      .toHaveAttribute("href", "https://github.com/owner/repo/issues/404#issuecomment-1");
  });

  it("returns focus to Link to thread when Escape closes the thread picker", async () => {
    setComments([]);
    await using screen = await render(
      <IssueDetailPanel environmentId={"env-1" as never} reference={reference} />,
    );
    const linkButton = screen.getByRole("button", { name: "Link to thread" });
    await act(() => (linkButton.element() as HTMLElement).focus());

    await userEvent.keyboard("{Enter}");
    const search = page.getByPlaceholder("Search threads or projects...");
    await expect.element(search).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(search).not.toBeInTheDocument();
    await expect.element(linkButton).toHaveFocus();
  });

  it("returns to an internal note after sending a Jira customer reply", async () => {
    state.comment.mockClear();
    const jiraRef = {
      ...reference,
      tracker: "jira" as never,
      host: "company.atlassian.net",
      scope: "HELP",
      key: "HELP-17",
    };
    await using screen = await render(
      <IssueCommentComposer
        environmentId={"env-1" as never}
        reference={jiraRef}
        blocked={null}
        audiences
      />,
    );
    const input = screen.getByRole("textbox", { name: "Add a comment" });
    await screen.getByRole("button", { name: "Internal note" }).click();
    await page.getByRole("menuitemradio", { name: "Reply to customer" }).click();
    await input.fill("Customer reply");
    await screen.getByRole("button", { name: "Comment", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Internal note" })).toBeVisible();
    expect(state.comment).toHaveBeenNthCalledWith(1, {
      environmentId: "env-1",
      input: { ...jiraRef, body: "Customer reply", audience: "public" },
    });
    await input.fill("Internal follow-up");
    await screen.getByRole("button", { name: "Comment", exact: true }).click();
    expect(state.comment).toHaveBeenNthCalledWith(2, {
      environmentId: "env-1",
      input: { ...jiraRef, body: "Internal follow-up", audience: "internal" },
    });
  });

  it("keeps an expanded comment expanded after switching to another tab and back", async () => {
    setComments([
      {
        id: "long",
        author: null,
        body: Array.from({ length: 40 }, (_, index) => `Log line ${index + 1}`).join("\n\n"),
        createdAt: "2026-01-02T00:00:00.000Z",
        url: "https://github.com/owner/repo/issues/7#issuecomment-long",
      },
    ]);
    const threadRef = { environmentId: "env-1", threadId: "thread-1" } as never;
    const issueTab = (
      <IssueDetailPanel
        key="issue-tab"
        environmentId={"env-1" as never}
        reference={reference}
        threadRef={threadRef}
      />
    );
    await using screen = await render(issueTab);
    await screen.getByRole("button", { name: "Show full comment" }).click();
    await expect.element(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();

    await screen.rerender(<div>Another tab</div>);
    await screen.rerender(issueTab);

    await expect
      .element(screen.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
  });
});
