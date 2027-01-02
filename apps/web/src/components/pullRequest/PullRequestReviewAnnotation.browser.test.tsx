import { EnvironmentId, ProjectId, type PullRequestReviewThread } from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { initializeI18n } from "~/i18n/initializeI18n";
import { registerCommands } from "~/shortcuts/dispatcher";
import { act, render } from "../../../test/render";
import { RightPanelSheet } from "../RightPanelSheet";
import { ReviewThreadCard } from "./PullRequestReviewAnnotation";

const thread: PullRequestReviewThread = {
  id: "thread",
  path: "a.ts",
  line: 3,
  side: "right",
  isResolved: false,
  isOutdated: false,
  comments: [
    {
      id: "comment",
      author: { login: "reviewer", name: null, avatarUrl: null },
      body: "Rename this.",
      createdAt: "2026-09-01T00:00:00Z",
      url: null,
    },
  ],
};

it("keeps a review reply open and unsent on IME, held and modified keys", async () => {
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const heard: Array<{ key: string; consumed: boolean }> = [];
  using _observer = {
    [Symbol.dispose]: registerCommands(
      {},
      { observe: (event, consumed) => heard.push({ key: event.key, consumed }) },
    ),
  };
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Draft");

  for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
    for (const keys of [
      { key: "Escape" },
      { key: "Enter", ctrlKey: true },
      { key: "Enter", metaKey: true },
    ]) {
      const label = JSON.stringify({ ...keys, ...composing });
      const event = new KeyboardEvent("keydown", {
        ...keys,
        ...composing,
        bubbles: true,
        cancelable: true,
      });
      await act(() => reply().element().dispatchEvent(event));
      expect(event.defaultPrevented, label).toBe(false);
      // The pull requests page leaves on an Escape nothing consumed.
      expect(heard, label).toEqual([]);
      await expect.element(reply()).toHaveValue("Draft");
    }
  }

  for (const keys of [
    { key: "Escape", repeat: true },
    { key: "Escape", shiftKey: true },
    { key: "Enter", ctrlKey: true, repeat: true },
  ]) {
    const label = JSON.stringify(keys);
    const event = new KeyboardEvent("keydown", { ...keys, bubbles: true, cancelable: true });
    await act(() => reply().element().dispatchEvent(event));
    expect(event.defaultPrevented, label).toBe(true);
    expect(heard, label).toEqual([]);
    await expect.element(reply()).toHaveValue("Draft");
  }
  expect(onReply).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect.element(reply()).not.toBeInTheDocument();
  expect(heard).toEqual([]);

  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("Draft");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(onReply).toHaveBeenCalledExactlyOnceWith("Draft");
});

it("keeps the indentation of a reply that opens with indented code", async () => {
  const onReply = vi.fn(async () => true);
  await using screen = await render(
    <ReviewThreadCard
      thread={thread}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await screen
    .getByRole("textbox", { name: "Reply to this conversation" })
    .fill("\n    const name = user.name;\n    return name;\n\n");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  // Four leading spaces open an indented code block on the host.
  expect(onReply).toHaveBeenCalledExactlyOnceWith("    const name = user.name;\n    return name;");
});

it("keeps a reply typed while the previous one was sending", async () => {
  const sends: Array<(sent: boolean) => void> = [];
  const onReply = vi.fn(() => new Promise<boolean>((resolve) => sends.push(resolve)));
  await using screen = await render(
    <ReviewThreadCard
      thread={{ ...thread, id: "typing-while-sending" }}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={onReply}
      onLoadMore={async () => null}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />,
  );
  const reply = () => screen.getByRole("textbox", { name: "Reply to this conversation" });
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  await reply().fill("First");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await reply().fill("Second");
  await act(() => sends[0]?.(true));
  await expect.element(reply()).toHaveValue("Second");

  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await act(() => sends[1]?.(true));
  expect(onReply.mock.calls).toEqual([["First"], ["Second"]]);
  await expect.element(reply()).not.toBeInTheDocument();
});

it("leaves the focus where the reader types when a refresh remounts an open edit or reply", async () => {
  const card = (key: string) => (
    <>
      <textarea aria-label="Elsewhere" />
      <ReviewThreadCard
        key={key}
        thread={{ ...thread, id: "remounted-while-typing-elsewhere" }}
        workspaceRoot="/workspace"
        canReply
        canResolve={false}
        canReact={false}
        environmentId={EnvironmentId.make("environment")}
        reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
        completionScope={null}
        pending={false}
        onReply={async () => true}
        onLoadMore={async () => null}
        canEditComment={() => true}
        onEditComment={async () => true}
        onToggleResolved={() => {}}
        onReacted={() => {}}
      />
    </>
  );
  await using screen = await render(card("first"));
  const elsewhere = screen.getByRole("textbox", { name: "Elsewhere" });
  for (const [index, { button, field }] of [
    { button: "Edit comment", field: "Edit comment" },
    { button: "Reply", field: "Reply to this conversation" },
  ].entries()) {
    await screen.getByRole("button", { name: button, exact: true }).click();
    const input = () => screen.getByRole("textbox", { name: field });
    await expect.element(input()).toHaveFocus();
    await input().fill("Unsent words");

    await elsewhere.click();
    await screen.rerender(card(`remount-${index}`));
    await expect.element(input()).toHaveValue("Unsent words");
    await expect.element(elsewhere).toHaveFocus();

    await input().click();
    await userEvent.keyboard("{Escape}");
    await expect.element(input()).not.toBeInTheDocument();
  }
});

it("offers to load more when someone replies after the last page was read", async () => {
  const comment = (id: string) => ({ ...thread.comments[0]!, id, body: `Body ${id}` });
  // One comment of this conversation is hidden on the host, which its count still includes.
  const pages = [[comment("2")], [comment("2"), comment("3")]];
  const onLoadMore = vi.fn(async () => ({ comments: pages.shift()!, nextCursor: null }));
  const card = (commentCount: number) => (
    <ReviewThreadCard
      thread={{
        ...thread,
        id: "grows-after-last-page",
        comments: [comment("1")],
        commentCount,
        nextCommentsCursor: "page-2",
      }}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={async () => true}
      onLoadMore={onLoadMore}
      canEditComment={() => false}
      onEditComment={async () => false}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />
  );
  await using screen = await render(card(3));
  const loadMore = screen.getByRole("button", { name: "Load more comments" });
  await loadMore.click();
  await expect.element(screen.getByText("Body 2")).toBeVisible();
  await expect.element(loadMore).not.toBeInTheDocument();

  await screen.rerender(card(4));
  await loadMore.click();
  await expect.element(screen.getByText("Body 3")).toBeVisible();
  await expect.element(loadMore).not.toBeInTheDocument();
  expect(onLoadMore.mock.calls).toEqual([["page-2"], ["page-2"]]);
});

it("still reports a comment changed on the host after a refresh remounts its open edit", async () => {
  const card = (key: string, body: string) => (
    <ReviewThreadCard
      key={key}
      thread={{
        ...thread,
        id: "changed-while-editing",
        comments: thread.comments.map((comment) => ({ ...comment, body })),
      }}
      workspaceRoot="/workspace"
      canReply
      canResolve={false}
      canReact={false}
      environmentId={EnvironmentId.make("environment")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      completionScope={null}
      pending={false}
      onReply={async () => true}
      onLoadMore={async () => null}
      canEditComment={() => true}
      onEditComment={async () => true}
      onToggleResolved={() => {}}
      onReacted={() => {}}
    />
  );
  await using screen = await render(card("first", "Original"));
  await screen.getByRole("button", { name: "Edit comment", exact: true }).first().click();
  const field = screen.getByRole("textbox", { name: "Edit comment" });
  await field.fill("My draft");
  await screen.rerender(card("second", "Changed on the host"));
  await expect.element(field).toHaveValue("My draft");
  await screen.getByRole("button", { name: "Keep my draft" }).click();
  await screen.rerender(card("third", "Changed on the host"));
  await expect.element(field).toHaveValue("My draft");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("Escape cancels a review reply without closing the right panel sheet", async () => {
  const onCloseSheet = vi.fn();
  await using _screen = await render(
    <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
      <ReviewThreadCard
        thread={thread}
        workspaceRoot="/workspace"
        canReply
        canResolve={false}
        canReact={false}
        environmentId={EnvironmentId.make("environment")}
        reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
        completionScope={null}
        pending={false}
        onReply={async () => true}
        onLoadMore={async () => null}
        canEditComment={() => false}
        onEditComment={async () => false}
        onToggleResolved={() => {}}
        onReacted={() => {}}
      />
    </RightPanelSheet>,
  );
  await act(() =>
    (page.getByRole("button", { name: "Reply", exact: true }).element() as HTMLElement).focus(),
  );
  await userEvent.keyboard("{Enter}");
  const reply = page.getByRole("textbox", { name: "Reply to this conversation" });
  await reply.fill("Draft");

  await userEvent.keyboard("{Escape}");
  await expect.element(reply).not.toBeInTheDocument();
  expect(onCloseSheet).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onCloseSheet).toHaveBeenCalledOnce();
});

it("renders the outdated label in the UI language", async () => {
  const translations = await getTranslationsSnapshot("de");
  using _locale = {
    [Symbol.dispose]() {
      // GTProvider leaves its locale in a cookie; this sets it back to English.
      initializeI18n(() => {});
    },
  };
  await using screen = await render(
    <GTProvider locale="de" translations={translations}>
      <ReviewThreadCard
        thread={{ ...thread, isOutdated: true }}
        workspaceRoot="/workspace"
        canReply
        canResolve={false}
        canReact={false}
        environmentId={EnvironmentId.make("environment")}
        reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
        completionScope={null}
        pending={false}
        onReply={async () => true}
        onLoadMore={async () => null}
        canEditComment={() => false}
        onEditComment={async () => false}
        onToggleResolved={() => {}}
        onReacted={() => {}}
      />
    </GTProvider>,
  );

  await expect.element(screen.getByText("Veraltet", { exact: true })).toBeVisible();
});
