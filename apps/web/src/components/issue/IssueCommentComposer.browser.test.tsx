import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { IssueCommentComposer } from "./IssueCommentComposer";

const { post, refreshIssueLists } = vi.hoisted(() => ({
  post: vi.fn(),
  refreshIssueLists: vi.fn(),
}));

vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  refreshIssueLists,
}));

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => post) as never,
}));
vi.mock(import("~/speech/useTextFieldSpeech"), () => ({
  TextFieldSpeechControls: () => <></>,
  useTextFieldSpeech: (({ text }: { text: string }) => ({
    submitAfterDictation: (submit: (text: string) => void) => submit(text),
  })) as never,
}));

it("returns focus to the comment field after posting", async () => {
  const { promise, resolve } = Promise.withResolvers<AsyncResult.AsyncResult<void>>();
  post.mockReset().mockReturnValue(promise);
  await using screen = await render(
    <IssueCommentComposer
      environmentId={EnvironmentId.make("test")}
      reference={{
        projectId: ProjectId.make("project"),
        tracker: IssueTrackerKind.make("github"),
        scope: "a/b",
        key: "1",
      }}
      blocked={null}
    />,
  );

  const field = screen.getByRole("textbox", { name: "Add a comment" });
  await field.fill("A comment");
  await screen.getByRole("button", { name: "Comment", exact: true }).click();
  await expect.element(field).toBeDisabled();
  refreshIssueLists.mockReset();
  resolve(AsyncResult.success(undefined));
  await expect.element(field).toHaveValue("");
  await expect.element(field).toHaveFocus();
  // The list row counts the new comment.
  expect(refreshIssueLists).toHaveBeenCalledExactlyOnceWith("test");
});

it("does not post on Cmd/Ctrl+Alt+Enter", async () => {
  post.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(
    <IssueCommentComposer
      environmentId={EnvironmentId.make("test")}
      reference={{
        projectId: ProjectId.make("project"),
        tracker: IssueTrackerKind.make("github"),
        scope: "a/b",
        key: "1",
      }}
      blocked={null}
    />,
  );
  const field = screen.getByRole("textbox", { name: "Add a comment" });
  await field.fill("A comment");
  await userEvent.keyboard("{Control>}{Alt>}{Enter}{/Alt}{/Control}");
  expect(post).not.toHaveBeenCalled();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
});
