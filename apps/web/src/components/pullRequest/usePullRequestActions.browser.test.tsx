import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type PullRequestRef,
} from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { Cause } from "effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { useComposerDraftStore } from "~/composerDraftStore";
import { ToastProvider } from "../ui/toast";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import {
  PullRequestSpeedActions,
  PullRequestSpeedModeContext,
  PullRequestSpeedModeProvider,
} from "./PullRequestSpeedActions";
import type { EnvironmentPullRequestEntry } from "./pullRequestList.logic";
import {
  usePullRequestActionRunner,
  usePullRequestCloseBatch,
  usePullRequestHandoffs,
} from "./usePullRequestActions";

const state = vi.hoisted(() => ({
  runAction: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      runAction: { ...actual.pullRequestEnvironment.runAction, permissionAtom: () => allowed },
    },
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => state.runAction) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("~/state/sourceControlActions"), () => ({
  usePreparePullRequestThreadAction: (() => ({ run: state.prepareThread })) as never,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function MergeButton({ reference }: { reference: PullRequestRef }) {
  const { actionPending, pendingAction, perform } = usePullRequestActionRunner({
    environmentId: EnvironmentId.make("environment"),
    reference,
    headSha: `head-${reference.number}`,
    terminology: sourceControlClients.get(undefined).changeRequest,
  });
  return (
    <button type="button" disabled={actionPending} onClick={() => void perform("merge")}>
      {pendingAction === "merge" ? "Merging..." : "Merge"}
    </button>
  );
}

function setup() {
  state.runAction.mockReset();
  state.newThread.mockReset();
  state.prepareThread.mockReset();
}

it("blocks immediate actions when the window missed Shift being released", async () => {
  setup();
  const onCloseSweepStart = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <PullRequestSpeedModeProvider>
        <PullRequestSpeedActions
          entry={{
            environmentId: EnvironmentId.make("environment"),
            projectId: ProjectId.make("project"),
            host: "github.com",
            repository: "owner/repo",
            number: 1,
            state: "open",
            isDraft: false,
          }}
          hostActions={new Set(["close", "merge"])}
          terminology={sourceControlClients.get(undefined).changeRequest}
          onCloseSweepStart={onCloseSweepStart}
        />
      </PullRequestSpeedModeProvider>
    </SharedTooltipProvider>,
  );
  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true }));
  });
  const close = screen.getByRole("button", { name: "Close #1" }).element();
  const merge = screen.getByRole("button", { name: "Merge #1" }).element();
  await act(() => {
    merge.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    close.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
  });
  expect(state.runAction).not.toHaveBeenCalled();
  expect(onCloseSweepStart).not.toHaveBeenCalled();
  await expect.element(close).not.toBeVisible();
});

it("keeps pending merges with their pull request when navigating between threads", async () => {
  setup();
  const first: PullRequestRef = {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number: 1,
  };
  const second = { ...first, number: 2 };
  const firstResult = deferred<{ _tag: "Success"; value: void }>();
  const secondResult = deferred<{ _tag: "Success"; value: void }>();
  state.runAction
    .mockReturnValueOnce(firstResult.promise)
    .mockReturnValueOnce(secondResult.promise);
  await using screen = await render(<MergeButton reference={first} />);
  const button = screen.getByRole("button");

  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("Merging...");
  await screen.rerender(
    <MergeButton reference={{ ...first, projectId: ProjectId.make("other-project") }} />,
  );
  await expect.element(button).toHaveTextContent("Merge");
  await expect.element(button).toBeEnabled();
  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await expect.element(button).toBeDisabled();
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("Merge");
  await expect.element(button).toBeEnabled();
  await userEvent.click(button);
  expect(state.runAction).toHaveBeenCalledTimes(2);
  // Each merge is pinned to the head its own row showed.
  expect(state.runAction.mock.calls.map(([call]) => call.input.expectedHeadSha)).toEqual([
    "head-1",
    "head-2",
  ]);

  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await expect.element(button).toBeDisabled();
  await act(async () => {
    firstResult.resolve({ _tag: "Success", value: undefined });
    await firstResult.promise;
  });
  await expect.element(button).toHaveTextContent("Merge");
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("Merging...");
  await act(async () => {
    secondResult.resolve({ _tag: "Success", value: undefined });
    await secondResult.promise;
  });
  await expect.element(button).toHaveTextContent("Merge");
});

function FixChecksButton() {
  const { startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: "https://github.com/owner/repo/pull/1",
    },
  });
  return (
    <button type="button" onClick={() => void startHandoff("fix", { prompt: "Fix the checks" })}>
      Fix
    </button>
  );
}

function CheckOutButton({
  number = 1,
  label = "Check out",
  prompt,
  onResult,
}: {
  number?: number;
  label?: string;
  prompt?: string;
  onResult?: (result: "failed" | undefined) => void;
}) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: `https://github.com/owner/repo/pull/${number}`,
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() =>
        void startHandoff("checkout", prompt === undefined ? null : { prompt }).then(onResult)
      }
    >
      {label}
    </button>
  );
}

it.each(["button", "escape"])(
  "stops a pull request handoff when its loading toast is dismissed with %s",
  async (dismissWith) => {
    setup();
    const prepared = deferred<{
      _tag: "Success";
      value: {
        branch: string;
        worktreePath: string;
        isOnPullRequestHead: boolean;
        pullRequest: { url: string };
      };
    }>();
    useComposerDraftStore.setState({ draftsByThreadKey: {} });
    state.newThread
      .mockResolvedValueOnce({ draftId: "draft-1", threadId: ThreadId.make("thread-1") })
      .mockResolvedValueOnce({ draftId: "draft-2", threadId: ThreadId.make("thread-1") });
    state.prepareThread.mockReturnValueOnce(prepared.promise);
    await using screen = await render(
      <ToastProvider>
        <FixChecksButton />
      </ToastProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Fix" }));
    const toast = screen.getByRole("dialog", { name: "Preparing the pull request checkout..." });
    await expect.element(toast).toBeVisible();
    if (dismissWith === "button") {
      await userEvent.click(toast.getByRole("button", { name: "Dismiss notification" }));
    } else {
      await userEvent.click(toast.getByText("Preparing the pull request checkout..."));
      await expect.element(toast).toHaveFocus();
      await userEvent.keyboard("{Escape}");
    }
    await expect.element(toast).not.toBeInTheDocument();
    await act(async () => {
      prepared.resolve({
        _tag: "Success",
        value: {
          branch: "pr-1",
          worktreePath: "/repo-worktrees/pr-1",
          isOnPullRequestHead: true,
          pullRequest: { url: "https://github.com/owner/repo/pull/1" },
        },
      });
      await prepared.promise;
    });

    expect(state.newThread).toHaveBeenCalledTimes(1);
    // Auto routing would otherwise move the draft to another machine and drop the checkout.
    expect(state.newThread.mock.calls[0]?.[1]).toEqual({ environmentSelection: "manual" });
    expect(
      useComposerDraftStore.getState().getComposerDraft("draft-2" as never)?.prompt ?? "",
    ).toBe("");
  },
);

it("reports a failed checkout so the prompt link can offer it again", async () => {
  setup();
  state.newThread.mockRejectedValueOnce(new Error("no thread"));
  const onResult = vi.fn();
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton onResult={onResult} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Check out" }));
  await expect.poll(() => onResult.mock.calls).toEqual([["failed"]]);
});

function batchPullRequestEntry(number: number): EnvironmentPullRequestEntry {
  return {
    environmentId: EnvironmentId.make("environment"),
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project"),
    projectTitle: "repo",
    repository: "owner/repo",
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/owner/repo/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `pr-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  };
}

function BatchCloseButton({ entries }: { entries: readonly EnvironmentPullRequestEntry[] }) {
  const { close } = usePullRequestCloseBatch(() => {});
  return (
    <button type="button" onClick={() => void close(entries)}>
      Close batch
    </button>
  );
}

it("uses singular wording when a single-entry batch close fails and plural for multi-entry batches", async () => {
  setup();
  state.runAction
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Permission denied")),
    })
    .mockResolvedValueOnce({ _tag: "Success", value: undefined })
    .mockResolvedValueOnce({
      _tag: "Failure",
      cause: Cause.fail(new Error("Permission denied")),
    });

  await using screen = await render(
    <ToastProvider>
      <BatchCloseButton entries={[batchPullRequestEntry(1)]} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Close batch" }));
  const firstToast = page.getByRole("dialog");
  await expect
    .element(page.getByRole("dialog", { name: "Closed 0 of 1 pull request", exact: true }))
    .toBeVisible();
  await userEvent.click(firstToast.getByRole("button", { name: "Dismiss notification" }));
  await expect.element(firstToast).not.toBeInTheDocument();

  await screen.rerender(
    <ToastProvider>
      <BatchCloseButton entries={[batchPullRequestEntry(2), batchPullRequestEntry(3)]} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Close batch" }));
  await expect
    .element(page.getByRole("dialog", { name: "Closed 1 of 2 pull requests", exact: true }))
    .toBeVisible();
});

it("shows the stacked Merge quick action's tooltip without letting it merge", async () => {
  setup();
  const hostActions = new Set(["merge"] as const);
  const renderActions = (closing: boolean) => (
    <SharedTooltipProvider>
      <PullRequestSpeedModeContext value={true}>
        <PullRequestSpeedActions
          entry={{ ...batchPullRequestEntry(1), stack: { number: 1, position: 1, size: 2 } }}
          hostActions={hostActions}
          terminology={sourceControlClients.get("github").changeRequest}
          closing={closing}
        />
      </PullRequestSpeedModeContext>
    </SharedTooltipProvider>
  );

  await using screen = await render(renderActions(false));
  const merge = screen.getByRole("button", { name: "Merge #1" });
  await expect.element(merge).toHaveAttribute("aria-disabled", "true");

  await userEvent.hover(merge);
  await expect
    .element(page.getByText("Open this pull request to merge its stack", { exact: true }))
    .toBeVisible();
  await userEvent.click(merge, { force: true });
  expect(state.runAction).not.toHaveBeenCalled();

  await screen.rerender(renderActions(true));
  await expect.element(merge).toBeDisabled();
});
