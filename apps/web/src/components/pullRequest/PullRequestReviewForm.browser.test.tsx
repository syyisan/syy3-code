import { createRef } from "react";
import { EnvironmentId, ProjectId, PullRequestOperationError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { PullRequestReviewForm } from "./PullRequestReviewForm";
import { pullRequestReviewKey, usePullRequestReviewStore } from "./pullRequestReviewStore";

const mocks = vi.hoisted(() => ({
  submit: vi.fn().mockResolvedValue({ _tag: "Success" }),
  queue: vi.fn<(submit: (text: string) => void) => void>(),
}));
vi.mock("~/speech/useTextFieldSpeech", () => ({
  TextFieldSpeechControls: () => null,
  useTextFieldSpeech: () => ({ blocksSubmission: true, submitAfterDictation: mocks.queue }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => mocks.submit }));
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  pullRequestEnvironment: { submitReview: {} } as never,
}));

it("submits only the line comments still in the draft when dictation finishes", async () => {
  mocks.submit.mockClear();
  mocks.queue.mockClear();
  const reference = { projectId: ProjectId.make("test"), repository: "test/repo", number: 1 };
  const key = pullRequestReviewKey(reference);
  const store = usePullRequestReviewStore.getState();
  store.clear(key);
  store.addComment(key, {
    id: "removed",
    body: "Do not post",
    path: "a.ts",
    position: { kind: "added", newLine: 1 },
    headSha: "reviewed-head",
  });
  await using screen = await render(
    <PullRequestReviewForm
      active
      environmentId={EnvironmentId.make("test")}
      reference={reference}
      headSha="reviewed-head"
      completionScope={null}
      term="pr"
      verdicts={["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={createRef()}
      pending={false}
      onPendingChange={vi.fn()}
      onSubmitted={vi.fn()}
      onRefused={vi.fn()}
    />,
  );
  await screen.getByRole("button", { name: "Submit review" }).click();
  await act(() => store.clear(key));
  await act(() => mocks.queue.mock.calls[0]![0]("Dictated summary"));
  expect(mocks.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        body: "Dictated summary",
        comments: [],
        expectedHeadSha: "reviewed-head",
      }),
    }),
  );
});

it("asks before it sends line comments written on another head, and drops none by itself", async () => {
  mocks.submit.mockClear();
  mocks.queue.mockClear();
  mocks.queue.mockImplementation((submit) => submit("Summary"));
  const reference = { projectId: ProjectId.make("test"), repository: "test/repo", number: 2 };
  const key = pullRequestReviewKey(reference);
  const store = usePullRequestReviewStore.getState();
  store.clear(key);
  const comment = (id: string, newLine: number, headSha?: string) =>
    store.addComment(key, {
      id,
      body: `Note ${id}`,
      path: "a.ts",
      position: { kind: "added", newLine },
      headSha,
    });
  comment("current", 1, "new-head");
  comment("old", 2, "old-head");
  comment("unknown", 3);
  await using screen = await render(
    <PullRequestReviewForm
      active
      environmentId={EnvironmentId.make("test")}
      reference={reference}
      headSha="new-head"
      completionScope={null}
      term="pr"
      verdicts={["comment"]}
      requestChangesSummaryRequired={false}
      textareaRef={createRef()}
      pending={false}
      onPendingChange={vi.fn()}
      onSubmitted={vi.fn()}
      onRefused={vi.fn()}
    />,
  );
  const submit = screen.getByRole("button", { name: "Submit review" });
  await expect.element(submit).toBeDisabled();
  await screen.getByRole("textbox", { name: "Review summary" }).fill("Summary");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  expect(mocks.queue).toHaveBeenCalledOnce();
  expect(mocks.submit).not.toHaveBeenCalled();
  await expect.element(screen.getByText("a.ts:2")).toBeVisible();
  await expect.element(screen.getByText("a.ts:1")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Remove the comment on a.ts:3" }).click();
  await screen.getByRole("button", { name: "Keep them on the shown commits" }).click();
  await submit.click();
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      input: expect.objectContaining({
        expectedHeadSha: "new-head",
        comments: [
          expect.objectContaining({ body: "Note current" }),
          expect.objectContaining({ body: "Note old" }),
        ],
      }),
    }),
  );
});

it.each([
  { posted: { comments: 1, body: false }, left: ["second"], summary: "Summary" },
  { posted: { comments: 2, body: true }, left: [], summary: "" },
  { posted: undefined, left: ["first", "second"], summary: "Summary" },
])("keeps only the unposted part of a refused review: $posted", async (scenario) => {
  const reference = { projectId: ProjectId.make("test"), repository: "test/repo", number: 3 };
  const key = pullRequestReviewKey(reference);
  const store = usePullRequestReviewStore.getState();
  store.clear(key);
  for (const id of ["first", "second"]) {
    store.addComment(key, {
      id,
      body: `Note ${id}`,
      path: "a.ts",
      position: { kind: "added", newLine: 1 },
      headSha: "head",
    });
  }
  store.setSummary(key, "Summary");
  mocks.queue.mockImplementation((submit) => submit("Summary"));
  mocks.submit.mockResolvedValueOnce({
    _tag: "Failure",
    cause: Cause.fail(
      new PullRequestOperationError({
        operation: "submitReview",
        detail: "Approval refused.",
        ...(scenario.posted === undefined ? {} : { postedReview: scenario.posted }),
      }),
    ),
  });
  const onRefused = vi.fn();
  await using screen = await render(
    <PullRequestReviewForm
      active
      environmentId={EnvironmentId.make("test")}
      reference={reference}
      headSha="head"
      completionScope={null}
      term="pr"
      verdicts={["approve"]}
      requestChangesSummaryRequired={false}
      textareaRef={createRef()}
      pending={false}
      onPendingChange={vi.fn()}
      onSubmitted={vi.fn()}
      onRefused={onRefused}
    />,
  );
  await screen.getByRole("button", { name: "Submit review" }).click();
  await expect.poll(() => onRefused.mock.calls.length).toBe(1);
  const state = usePullRequestReviewStore.getState();
  expect((state.drafts[key] ?? []).map((comment) => comment.id)).toEqual(scenario.left);
  expect(state.summaries[key] ?? "").toBe(scenario.summary);
});
