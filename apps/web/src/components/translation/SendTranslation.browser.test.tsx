import {
  type ContentTranslationInput,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type PullRequestDetailView,
  SourceControlProviderKind,
  TextGenerationError,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { createRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({ translate: vi.fn(), send: vi.fn() }));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) =>
    command.label.includes("content:translate") ? state.translate : state.send) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((
    _environmentId: string,
    select: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown,
  ) => select({ ...DEFAULT_UNIFIED_SETTINGS, contentTranslationLanguage: "ja" })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      ["environment", { environment: { capabilities: { contentTranslation: true } } }],
    ])) as never,
}));
vi.mock(import("~/state/contentTranslation"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    contentTranslationEnvironment: {
      translate: {
        ...actual.contentTranslationEnvironment.translate,
        permissionAtom: () => allowed,
      },
    },
  };
});
vi.mock(import("~/speech/useTextFieldSpeech"), async (original) => ({
  ...(await original()),
  TextFieldSpeechControls: () => <></>,
  useTextFieldSpeech: (({ text }: { text: string }) => ({
    cancel: () => {},
    submitAfterDictation: (submit: (text: string) => void) => submit(text),
  })) as never,
}));

import "~/index.css";
import { useContentTranslationStore } from "~/state/contentTranslation";
import { act, render } from "../../../test/render";
import { IssueCommentComposer } from "../issue/IssueCommentComposer";
import { ReviewThreadCard } from "../pullRequest/PullRequestReviewAnnotation";
import { PullRequestComposer } from "../pullRequest/PullRequestComposer";
import { PullRequestReviewForm } from "../pullRequest/PullRequestReviewForm";
import {
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "../pullRequest/pullRequestReviewStore";
import { ContentTranslationScope, TranslatedText } from "./ContentTranslation";

const environmentId = EnvironmentId.make("environment");
const QUESTION = "Please explain why the timeout has to be longer in this case.";
const QUESTION_JA = "この場合にタイムアウトを長くする理由を説明してください。";
const ANSWER_JA = "再起動に時間がかかるため、長くしています。";
const ANSWER = "It is longer because the restart takes time.";
const LINE_JA = "この行の名前を変えてください。";
const LINE = "Please rename what this line declares.";
const translations: Readonly<Record<string, string>> = {
  [QUESTION]: QUESTION_JA,
  [ANSWER_JA]: ANSWER,
  [LINE_JA]: LINE,
};

const success = (value: unknown) => ({ _tag: "Success", value });
const translated = ({ input }: { readonly input: ContentTranslationInput }) =>
  Promise.resolve(success({ _tag: "Translated", text: translations[input.text], complete: true }));
const refused = {
  _tag: "Failure",
  cause: Cause.fail(
    new TextGenerationError({
      operation: "generateContentTranslation",
      detail: "Usage limit reached.",
    }),
  ),
};

function setup() {
  state.translate.mockReset().mockImplementation(translated);
  state.send.mockReset().mockResolvedValue(success(undefined));
  useContentTranslationStore.setState({ entries: new Map() });
  usePullRequestReviewStore.setState({ commentBodies: {}, summaries: {}, drafts: {} });
}

const issuePage = (key = "1") => (
  <ContentTranslationScope
    environmentId={environmentId}
    subject={`https://example.com/issues/${key}`}
    className=""
  >
    <TranslatedText text={QUESTION}>{({ text }) => <p>{text}</p>}</TranslatedText>
    <IssueCommentComposer
      key={key}
      environmentId={environmentId}
      reference={{
        projectId: ProjectId.make("project"),
        tracker: IssueTrackerKind.make("github"),
        scope: "a/b",
        key,
      }}
      blocked={null}
    />
  </ContentTranslationScope>
);

type Screen = Awaited<ReturnType<typeof render>>;
const readTranslated = async (screen: Screen) => {
  await screen.getByRole("button", { name: "Translate", exact: true }).click();
  await expect.element(screen.getByText(QUESTION_JA)).toBeVisible();
  state.translate.mockClear();
};
const comment = async (screen: Screen, text: string) => {
  await screen.getByRole("textbox", { name: "Add a comment" }).fill(text);
  await screen.getByRole("button", { name: "Comment", exact: true }).click();
};
const sentBodies = () => state.send.mock.calls.map(([call]) => call.input.body);
const question = (screen: Screen) => screen.getByRole("dialog");

it("sends without asking when no translation is shown or the text is already in their language", async () => {
  setup();
  await using screen = await render(issuePage());
  await comment(screen, ANSWER_JA);
  await vi.waitFor(() => expect(sentBodies()).toEqual([ANSWER_JA]));

  await readTranslated(screen);
  await comment(screen, ANSWER);
  await vi.waitFor(() => expect(sentBodies()).toEqual([ANSWER_JA, ANSWER]));

  await screen.getByRole("button", { name: "Show original" }).click();
  await comment(screen, ANSWER_JA);
  await vi.waitFor(() => expect(sentBodies()).toEqual([ANSWER_JA, ANSWER, ANSWER_JA]));
  expect(state.translate).not.toHaveBeenCalled();
  await expect.element(question(screen)).not.toBeInTheDocument();
});

it("sends the edited translation once, and only after it was shown", async () => {
  setup();
  await using screen = await render(issuePage());
  await readTranslated(screen);
  await comment(screen, ANSWER_JA);
  await expect.element(question(screen)).toBeVisible();
  expect(state.translate).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Translate to English" }).click();
  const preview = question(screen).getByRole("textbox", { name: "Comment" });
  await expect.element(preview).toHaveValue(ANSWER);
  expect(state.translate.mock.calls[0]![0].input).toMatchObject({
    text: ANSWER_JA,
    targetLanguage: "en",
    trigger: "manual",
  });
  expect(state.send).not.toHaveBeenCalled();

  await preview.fill(`${ANSWER} Sorry!`);
  const send = screen.getByRole("button", { name: "Send translation" }).element() as HTMLElement;
  await act(async () => {
    send.click();
    send.click();
  });
  await expect.element(question(screen)).not.toBeInTheDocument();
  expect(sentBodies()).toEqual([`${ANSWER} Sorry!`]);
  const draft = screen.getByRole("textbox", { name: "Add a comment" });
  await expect.element(draft).toHaveValue("");
  await expect.element(draft).toHaveFocus();
});

it("keeps the draft and the edited translation when the post is refused", async () => {
  setup();
  await using screen = await render(issuePage());
  await readTranslated(screen);
  await comment(screen, ANSWER_JA);
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await question(screen).getByRole("textbox", { name: "Comment" }).fill("My own words.");
  state.send.mockResolvedValue({ _tag: "Failure", cause: Cause.fail(new Error("refused")) });
  await screen.getByRole("button", { name: "Send translation" }).click();
  const draft = screen.getByRole("textbox", { name: "Add a comment" });
  await expect.element(draft).toBeEnabled();
  await expect.element(draft).toHaveValue(ANSWER_JA);

  await screen.getByRole("button", { name: "Comment", exact: true }).click();
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await expect
    .element(question(screen).getByRole("textbox", { name: "Comment" }))
    .toHaveValue("My own words.");
  expect(state.translate).toHaveBeenCalledTimes(1);
});

it("keeps the draft when translating fails or is given up, and can send it as written", async () => {
  setup();
  await using screen = await render(issuePage());
  await readTranslated(screen);
  const draft = screen.getByRole("textbox", { name: "Add a comment" });

  const slow = Promise.withResolvers<unknown>();
  state.translate.mockReturnValueOnce(slow.promise);
  await comment(screen, ANSWER_JA);
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await screen.getByRole("button", { name: "Cancel" }).click();
  await act(async () =>
    slow.resolve(success({ _tag: "Translated", text: ANSWER, complete: true })),
  );
  await expect.element(question(screen)).not.toBeInTheDocument();
  expect(state.send).not.toHaveBeenCalled();
  await expect.element(draft).toHaveValue(ANSWER_JA);
  await expect.element(draft).toHaveFocus();

  state.translate.mockResolvedValueOnce(refused);
  await screen.getByRole("button", { name: "Comment", exact: true }).click();
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await expect.element(screen.getByText("Could not translate: Usage limit reached.")).toBeVisible();
  expect(state.send).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Send as written" }).click();
  await vi.waitFor(() => expect(sentBodies()).toEqual([ANSWER_JA]));
});

it("does not offer to send a translation that left part of the text in the writer's language", async () => {
  setup();
  await using screen = await render(issuePage());
  await readTranslated(screen);
  state.translate.mockResolvedValueOnce(
    success({ _tag: "Translated", text: `${ANSWER}\n\n${LINE_JA}`, complete: false }),
  );
  await comment(screen, `${ANSWER_JA}\n\n${LINE_JA}`);
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await expect
    .element(screen.getByText("Could not translate: Some passages could not be translated."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Send translation" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(state.send).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("textbox", { name: "Add a comment" }))
    .toHaveValue(`${ANSWER_JA}\n\n${LINE_JA}`);
});

it("sends nothing when the draft or the page changed while the question was open", async () => {
  setup();
  await using screen = await render(issuePage());
  await readTranslated(screen);
  await comment(screen, ANSWER_JA);
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await expect.element(screen.getByRole("button", { name: "Send translation" })).toBeVisible();
  const [draftKey] = Object.keys(usePullRequestReviewStore.getState().commentBodies);
  await act(() => usePullRequestReviewStore.getState().setCommentBody(draftKey!, LINE_JA));
  await screen.getByRole("button", { name: "Send translation" }).click();
  await expect.element(question(screen)).not.toBeInTheDocument();
  await expect.element(screen.getByRole("textbox", { name: "Add a comment" })).toHaveValue(LINE_JA);

  await screen.getByRole("button", { name: "Comment", exact: true }).click();
  await expect.element(question(screen)).toBeVisible();
  await screen.rerender(issuePage("2"));
  await screen.getByRole("button", { name: "Send as written" }).click();
  await expect.element(question(screen)).not.toBeInTheDocument();
  expect(state.send).not.toHaveBeenCalled();
  expect(usePullRequestReviewStore.getState().commentBodies[draftKey!]).toBe(LINE_JA);
});

it("translates a review's summary and line comments together or sends none of them", async () => {
  setup();
  const reference = { projectId: ProjectId.make("project"), repository: "a/b", number: 1 };
  const reviewKey = pullRequestReviewKey(reference);
  const store = usePullRequestReviewStore.getState();
  store.setSummary(reviewKey, ANSWER_JA);
  const line = {
    id: "line",
    path: "a.ts",
    position: { kind: "added" as const, newLine: 3 },
    headSha: "head",
  };
  store.addComment(reviewKey, { ...line, body: LINE_JA });
  await using screen = await render(
    <ContentTranslationScope
      environmentId={environmentId}
      subject="https://example.com/pull/1"
      className=""
    >
      <TranslatedText text={QUESTION}>{({ text }) => <p>{text}</p>}</TranslatedText>
      <PullRequestReviewForm
        active
        environmentId={environmentId}
        reference={reference}
        headSha="head"
        completionScope={null}
        term="pr"
        verdicts={["comment"]}
        requestChangesSummaryRequired={false}
        textareaRef={createRef()}
        pending={false}
        onPendingChange={vi.fn()}
        onSubmitted={vi.fn()}
        onRefused={vi.fn()}
      />
    </ContentTranslationScope>,
  );
  await readTranslated(screen);
  state.translate.mockImplementation(async (call: { readonly input: ContentTranslationInput }) =>
    call.input.text === LINE_JA ? refused : translated(call),
  );
  await screen.getByRole("button", { name: "Submit review" }).click();
  await screen.getByRole("button", { name: "Translate to English" }).click();
  await expect.element(screen.getByText("Could not translate: Usage limit reached.")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Send translation" }))
    .not.toBeInTheDocument();
  expect(state.send).not.toHaveBeenCalled();

  state.translate.mockImplementation(translated);
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(question(screen).getByRole("textbox", { name: "a.ts:3" })).toHaveValue(LINE);
  await userEvent.click(screen.getByRole("button", { name: "Send translation" }));
  await vi.waitFor(() => expect(state.send).toHaveBeenCalledOnce());
  expect(state.send.mock.calls[0]![0].input).toMatchObject({
    body: ANSWER,
    comments: [{ ...line, body: LINE }],
    expectedHeadSha: "head",
  });
  await vi.waitFor(() =>
    expect(usePullRequestReviewStore.getState().drafts[reviewKey] ?? []).toEqual([]),
  );
});

it("offers a conversation's own language for a reply, and keeps the reply when it is not posted", async () => {
  setup();
  const german =
    "Bitte erkläre, warum das hier nicht für alle Werte gilt und was wir ändern müssen.";
  const onReply = vi.fn().mockResolvedValue(false);
  await using screen = await render(
    <ContentTranslationScope
      environmentId={environmentId}
      subject="https://example.com/pull/2"
      className=""
    >
      <TranslatedText text={QUESTION}>{({ text }) => <p>{text}</p>}</TranslatedText>
      <ReviewThreadCard
        thread={{
          id: "thread",
          path: "a.ts",
          line: 1,
          side: "right",
          isResolved: false,
          isOutdated: false,
          comments: [
            {
              id: "1",
              author: { login: "reviewer", name: null, avatarUrl: null },
              body: german,
              createdAt: "2026-09-01T00:00:00Z",
              url: null,
            },
          ],
        }}
        workspaceRoot="/workspace"
        canReply
        canResolve={false}
        canReact={false}
        environmentId={environmentId}
        reference={{ projectId: ProjectId.make("project"), repository: "a/b", number: 2 }}
        completionScope={null}
        pending={false}
        onReply={onReply}
        onLoadMore={async () => null}
        canEditComment={() => false}
        onEditComment={async () => false}
        onToggleResolved={() => {}}
        onReacted={() => {}}
      />
    </ContentTranslationScope>,
  );
  await screen.getByRole("button", { name: "Translate", exact: true }).first().click();
  await expect.element(screen.getByText(QUESTION_JA)).toBeVisible();
  await screen.getByRole("button", { name: "Reply", exact: true }).click();
  const field = screen.getByRole("textbox", { name: "Reply to this conversation" });
  await field.fill(ANSWER_JA);
  await screen.getByRole("button", { name: "Reply", exact: true }).last().click();
  await screen.getByRole("button", { name: "Cancel" }).last().click();
  await expect.element(question(screen)).not.toBeInTheDocument();
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await screen.getByRole("button", { name: "Translate to German" }).click();
  await screen.getByRole("button", { name: "Send translation" }).click();
  await vi.waitFor(() => expect(onReply).toHaveBeenCalledExactlyOnceWith(ANSWER));
  await expect.element(field).toHaveValue(ANSWER_JA);
});

const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Keep the connection",
  body: QUESTION,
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
  commits: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  capabilities: {
    diff: true,
    comment: true,
    search: true,
    actions: [],
    mergeMethods: [],
    review: { inlineComment: false, reply: false, resolve: false, verdicts: ["comment"] },
    reviewers: { request: false, listCandidates: false },
    edit: { changeRequest: true, comment: true },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: false,
    verdicts: ["comment"],
    requestReviewers: false,
  },
};

const composerPage = () => (
  <ContentTranslationScope environmentId={environmentId} subject={detail.url} className="">
    <input aria-label="Search" />
    <TranslatedText text={QUESTION}>{({ text }) => <p>{text}</p>}</TranslatedText>
    <PullRequestComposer
      environmentId={environmentId}
      reference={{ projectId: detail.projectId, repository: "owner/repo", number: 1 }}
      detail={detail}
      shownHeadSha="head"
      actionPending={false}
      onCommentAction={async () => ({ commentPosted: true })}
      onCommented={() => {}}
      onReviewSubmitted={() => {}}
    />
  </ContentTranslationScope>
);

it.each([
  { mode: "Comment", field: "Comment on this pull request", submit: "Comment" },
  { mode: "Review", field: "Review summary", submit: "Submit review" },
])(
  "returns to the open $mode composer when the question is dismissed or the post fails",
  async ({ mode, field, submit }) => {
    setup();
    await using screen = await render(composerPage());
    await readTranslated(screen);
    await screen.getByRole("button", { name: "Comment on pull request" }).click();
    await screen.getByRole("button", { name: mode, exact: true }).first().click();
    const draft = screen.getByRole("textbox", { name: field });
    await draft.fill(ANSWER_JA);
    const ask = async () => {
      await screen.getByRole("button", { name: submit, exact: true }).last().click();
      await expect.element(screen.getByText("Translate before sending?")).toBeVisible();
    };
    const dismissals = [
      () => screen.getByRole("button", { name: "Cancel" }).click(),
      () => userEvent.keyboard("{Escape}"),
      () => userEvent.click(document.body, { position: { x: 5, y: 5 }, force: true }),
    ];
    for (const dismiss of dismissals) {
      await ask();
      await dismiss();
      await expect.element(screen.getByText("Translate before sending?")).not.toBeInTheDocument();
      await expect.element(draft).toBeVisible();
      await expect.element(draft).toHaveFocus();
      await expect.element(draft).toHaveValue(ANSWER_JA);
    }
    expect(state.send).not.toHaveBeenCalled();

    const posting = Promise.withResolvers<unknown>();
    state.send.mockReturnValue(posting.promise);
    await ask();
    await screen.getByRole("button", { name: "Send as written" }).click();
    await vi.waitFor(() => expect(state.send).toHaveBeenCalledOnce());
    await expect.element(screen.getByText("Translate before sending?")).not.toBeInTheDocument();
    await expect.element(draft).toBeVisible();
    await act(async () =>
      posting.resolve({ _tag: "Failure", cause: Cause.fail(new Error("refused")) }),
    );
    await expect.element(draft).toBeVisible();
    await expect.element(draft).toHaveValue(ANSWER_JA);

    state.send.mockResolvedValue(success(undefined));
    await ask();
    await screen.getByRole("button", { name: "Send as written" }).click();
    await expect.element(draft).not.toBeInTheDocument();
  },
);

it.each([
  { mode: "Comment", field: "Comment on this pull request", submit: "Comment" },
  { mode: "Review", field: "Review summary", submit: "Submit review" },
])(
  "does not submit a pull request $mode twice on rapid double clicks",
  async ({ mode, field, submit }) => {
    setup();
    const posting = Promise.withResolvers<unknown>();
    state.send.mockReturnValue(posting.promise);
    await using screen = await render(composerPage());
    await screen.getByRole("button", { name: "Comment on pull request" }).click();
    await screen.getByRole("button", { name: mode, exact: true }).first().click();
    await screen.getByRole("textbox", { name: field }).fill(ANSWER_JA);
    const button = screen
      .getByRole("button", { name: submit, exact: true })
      .last()
      .element() as HTMLElement;
    await act(async () => {
      button.click();
      button.click();
    });
    await vi.waitFor(() => expect(state.send).toHaveBeenCalled());
    expect(state.send).toHaveBeenCalledTimes(1);
    await act(async () => posting.resolve(success(undefined)));
  },
);
