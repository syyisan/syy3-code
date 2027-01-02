import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { IssueCommentComposer } from "./IssueCommentComposer";

const { post, refreshIssueLists, speechInput } = vi.hoisted(() => ({
  speechInput: vi.fn(),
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
  useTextFieldSpeech: ((input: { text: string }) => {
    speechInput(input);
    return { submitAfterDictation: (submit: (text: string) => void) => submit(input.text) };
  }) as never,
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

it("keeps a draft per issue when the composer closes, and clears it when its post lands", async () => {
  const { promise, resolve } = Promise.withResolvers<AsyncResult.AsyncResult<void>>();
  post.mockReset().mockReturnValue(promise);
  const composer = (key: string) => (
    <IssueCommentComposer
      environmentId={EnvironmentId.make("test")}
      reference={{
        projectId: ProjectId.make("project"),
        tracker: IssueTrackerKind.make("github"),
        scope: "a/b",
        key,
      }}
      blocked={null}
    />
  );
  await using screen = await render(composer("kept"));
  const field = screen.getByRole("textbox", { name: "Add a comment" });
  await field.fill("Half a thought");
  await screen.rerender(<></>);
  await screen.rerender(composer("other"));
  await expect.element(field).toHaveValue("");
  await screen.rerender(composer("kept"));
  await expect.element(field).toHaveValue("Half a thought");

  await screen.getByRole("button", { name: "Comment", exact: true }).click();
  await screen.rerender(<></>);
  await screen.rerender(composer("kept"));
  await expect.element(field).toBeDisabled();
  resolve(AsyncResult.success(undefined));
  await expect.element(field).toHaveValue("");
  await expect.element(field).toBeEnabled();
  expect(post).toHaveBeenCalledOnce();
});

it("posts once on a real double click", async () => {
  post.mockReset().mockReturnValue(new Promise(() => {}));
  await using screen = await render(
    <IssueCommentComposer
      environmentId={EnvironmentId.make("test")}
      reference={{
        projectId: ProjectId.make("project"),
        tracker: IssueTrackerKind.make("github"),
        scope: "a/b",
        key: "double",
      }}
      blocked={null}
    />,
  );
  await screen.getByRole("textbox", { name: "Add a comment" }).fill("Once");
  await screen.getByRole("button", { name: "Comment", exact: true }).dblClick({ force: true });
  expect(post).toHaveBeenCalledOnce();
});

it("keeps a running dictation when the connection drops, and only blocks a new one", async () => {
  await using _screen = await render(
    <IssueCommentComposer
      environmentId={EnvironmentId.make("test")}
      reference={{
        projectId: ProjectId.make("project"),
        tracker: IssueTrackerKind.make("github"),
        scope: "a/b",
        key: "1",
      }}
      blocked="Disconnected"
    />,
  );
  expect(speechInput).toHaveBeenLastCalledWith(
    expect.objectContaining({ disabled: false, startDisabled: true }),
  );
});
