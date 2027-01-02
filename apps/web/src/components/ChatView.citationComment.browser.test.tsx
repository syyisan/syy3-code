import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { MessageId, RuntimeRequestId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  serializeAssistantCitation,
  withAssistantCitationComment,
} from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { composerTargetKey, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { questionAttachmentDraftId, usePendingUserInputAnswers } from "~/questionAttachments";
import { getRouter } from "~/router";
import {
  dispatchedCommands,
  emitThreadEvent,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  threadWithQuestion,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

const voice = vi.hoisted(() => ({
  activeOwner: null as string | null,
  dictating: false,
  composerDisabled: undefined as boolean | undefined,
  queuedSend: null as ((text: string) => void) | null,
}));
vi.mock(import("~/speech/useEnvironmentSpeechInput"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useEnvironmentSpeechInput: (input) => {
      const speech = actual.useEnvironmentSpeechInput(input);
      if (!voice.dictating || input.persistentDraft === undefined) return speech;
      voice.composerDisabled = input.disabled;
      return {
        ...speech,
        blocksSubmission: true,
        submitAfterDictation: (submit) => void (voice.queuedSend = submit),
      };
    },
  };
});
vi.mock(import("~/speech/voiceInputSession"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    hasActiveVoiceInputMatching: (predicate) =>
      voice.activeOwner !== null && predicate(voice.activeOwner),
  };
});
// The socket is the only other fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const citationOf = (thread: FakeThread) => ({
  version: 1 as const,
  environmentId: ENVIRONMENT_ID,
  threadId: thread.id,
  messageId: MessageId.make(`${thread.id}-assistant-0`),
  text: "Answer 0",
  start: 0,
  end: 8,
  prefix: "",
  suffix: "",
});
const commented = (thread: FakeThread, comment: string) =>
  serializeAssistantCitation(withAssistantCitationComment(citationOf(thread), comment));
const promptOf = (thread: FakeThread) =>
  useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
    ?.prompt ?? "";

async function openThread(thread: FakeThread) {
  voice.activeOwner = null;
  voice.dictating = false;
  voice.queuedSend = null;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  const app = await render(<AppRoot router={router} />, { router: false });
  return Object.assign(app, { router });
}

function threadWithOpenQuestion(name: string): FakeThread {
  const thread = threadWithQuestion(name, "Which one?");
  const items = thread.items.map((item) =>
    item.type === "user_input_request"
      ? {
          ...item,
          questions: item.questions.map((entry) => ({ ...entry, allowCustomAnswer: true })),
        }
      : item,
  );
  return { ...thread, items };
}

async function typeCitationComment(text: string) {
  await userEvent.click(page.getByRole("button", { name: "Add comment to citation" }));
  await expect.element(page.getByLabelText("Comment on selected text")).toHaveFocus();
  await userEvent.keyboard(text);
}

it("keeps an unsaved citation comment when something else edits the same draft", async () => {
  const thread = threadWithHistory("thread-comment-rewrite", 1);
  using _environment = installFakeEnvironment([thread]);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const drafts = useComposerDraftStore.getState();
  drafts.setPrompt(threadRef, `See ${serializeAssistantCitation(citationOf(thread))} `);
  await using _app = await openThread(thread);
  await typeCitationComment("check this");

  await act(async () => drafts.setPrompt(threadRef, `${promptOf(thread)}and the image`));

  await vi.waitFor(() =>
    expect(promptOf(thread)).toBe(`See ${commented(thread, "check this")} and the image`),
  );
});

it("keeps an unsaved comment in a question's answer, not in another thread's draft", async () => {
  const thread = threadWithOpenQuestion("thread-comment-question");
  const other = threadWithHistory("thread-comment-other", 1);
  using _environment = installFakeEnvironment([thread, other]);
  const answerKey = userInputDraftKey(
    ENVIRONMENT_ID,
    thread.id,
    RuntimeRequestId.make(`${thread.id}-request`),
  );
  const answer = (comment: string) => ({ choice: { customAnswer: commented(thread, comment) } });
  usePendingUserInputAnswers.setState({ [answerKey]: answer("") });
  await using app = await openThread(thread);
  await typeCitationComment("for the answer");

  await act(() => app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` }));
  await expect.element(page.getByText(`Answer 0 for ${other.id}.`)).toBeVisible();

  expect(usePendingUserInputAnswers.getState()[answerKey]).toEqual(answer("for the answer"));
  expect(promptOf(thread)).toBe("");
  expect(promptOf(other)).toBe("");
});

it("does not send the prompt while a comment on one of its citations is being dictated", async () => {
  const thread = threadWithHistory("thread-comment-dictating", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const prompt = `See ${serializeAssistantCitation(citationOf(thread))} `;
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);
  await using _app = await openThread(thread);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const sent = () => dispatchedCommands().filter(({ type }) => type === "message.dispatch");

  voice.activeOwner = JSON.stringify(["citation", composerTargetKey(threadRef), "href", 0]);
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");
  expect(promptOf(thread)).toBe(prompt);
  expect(sent()).toEqual([]);
  await expect.element(page.getByText("Finish voice input")).toBeVisible();

  voice.activeOwner = JSON.stringify(["citation", "another-draft", "href", 0]);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sent()).toHaveLength(1));
});

it("says why an answer is not sent while a comment on one of its citations is being dictated", async () => {
  const thread = threadWithOpenQuestion("thread-comment-answer-dictating");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const requestId = RuntimeRequestId.make(`${thread.id}-request`);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(ENVIRONMENT_ID, thread.id, requestId)]: {
      choice: { customAnswer: commented(thread, "") },
    },
  });
  await using _app = await openThread(thread);
  await expect.element(page.getByRole("button", { name: "Add comment to citation" })).toBeVisible();
  const before = dispatchedCommands().length;

  voice.activeOwner = JSON.stringify([
    "citation",
    questionAttachmentDraftId(ENVIRONMENT_ID, thread.id, requestId, "choice"),
    "href",
    0,
  ]);
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await expect.element(page.getByText("Finish voice input")).toBeVisible();
  expect(dispatchedCommands()).toHaveLength(before);
});

it("keeps dictating when an approval arrives, and holds the send queued before it", async () => {
  const thread = threadWithHistory("thread-dictation-approval", 1);
  const asking = threadWithQuestion("thread-dictation-approval", "Unused");
  const [request] = asking.runtimeRequests ?? [];
  const question = asking.items.at(-1);
  if (!request || question?.type !== "user_input_request") throw new Error("no request");
  const { questions: _questions, responseMode: _mode, type: _type, ...item } = question;
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  useComposerDraftStore.getState().setPrompt(threadRef, "Ship it");
  await using _app = await openThread(thread);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const sent = () => dispatchedCommands().filter(({ type }) => type !== "thread.visit");

  voice.dictating = true;
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{End} now");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(voice.queuedSend).not.toBeNull());
  const before = sent().length;

  await emitThreadEvent(thread.id, {
    type: "turn-item.updated",
    payload: {
      ...item,
      type: "approval_request",
      requestKind: "command",
      prompt: "rm -rf build",
    },
  });
  await emitThreadEvent(thread.id, {
    type: "runtime-request.updated",
    payload: { ...request, kind: "command", responseCapability: { type: "live" } } as never,
  });
  await expect.element(page.getByText("rm -rf build")).toBeVisible();
  await act(async () => voice.queuedSend?.("Ship it now"));

  expect(voice.composerDisabled).toBe(false);
  expect(sent()).toHaveLength(before);
  expect(promptOf(thread)).toBe("Ship it now");
});
