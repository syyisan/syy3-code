import {
  type ContentTranslationInput,
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  type PullRequestDetailView,
  SourceControlProviderKind,
  TextGenerationError,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  automatic: true,
  supported: true,
  translate: vi.fn(),
  update: vi.fn(),
}));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) =>
    command.label.includes("content:translate") ? state.translate : state.update) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((select?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select ? select(DEFAULT_CLIENT_SETTINGS) : DEFAULT_CLIENT_SETTINGS) as never,
  useEnvironmentSettings: ((
    _environmentId: string,
    select: (settings: typeof DEFAULT_UNIFIED_SETTINGS) => unknown,
  ) =>
    select({
      ...DEFAULT_UNIFIED_SETTINGS,
      contentTranslationEnabled: state.automatic,
      contentTranslationLanguage: "ja",
    })) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      ["environment", { environment: { capabilities: { contentTranslation: state.supported } } }],
    ])) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      update: { ...actual.pullRequestEnvironment.update, permissionAtom: () => allowed },
    },
  };
});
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

import "~/index.css";
import { useContentTranslationStore } from "~/state/contentTranslation";
import { act, render } from "../../../test/render";
import { PullRequestSummaryTab } from "../pullRequest/PullRequestSummaryTab";
import { ContentTranslationScope } from "./ContentTranslation";

const environmentId = EnvironmentId.make("environment");
const LEAD = "This change keeps the connection open while the server restarts.";
const LEAD_JA = "この変更は、サーバーの再起動中も接続を保ちます。";
const BODY = `${LEAD}\n\n- [ ] Check it by hand`;
const BODY_JA = `${LEAD_JA}\n\n- [ ] 手で確かめる`;
const REMARK = "Please explain why the timeout has to be longer in this case.";
const REMARK_JA = "この場合にタイムアウトを長くする理由を説明してください。";

const comment = {
  id: "10",
  kind: "review-comment" as const,
  body: REMARK,
  author: { login: "reviewer", name: null, avatarUrl: null },
  createdAt: "2026-09-01T00:00:00Z",
  url: null,
  path: null,
  reviewState: null,
};
const detail: PullRequestDetailView = {
  provider: SourceControlProviderKind.make("github"),
  projectId: ProjectId.make("project"),
  projectTitle: "Project",
  workspaceRoot: "/workspace",
  repository: "owner/repo",
  number: 1,
  title: "Keep the connection",
  body: BODY,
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
  comments: [comment],
  commentCount: 1,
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

const translations: Readonly<Record<string, string>> = { [BODY]: BODY_JA, [REMARK]: REMARK_JA };

function setup(options: { readonly automatic: boolean }) {
  state.automatic = options.automatic;
  state.supported = true;
  state.update.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.translate
    .mockReset()
    .mockImplementation(async ({ input }: { readonly input: ContentTranslationInput }) => ({
      _tag: "Success",
      value: { _tag: "Translated", text: translations[input.text], complete: true },
    }));
  useContentTranslationStore.setState({ entries: new Map() });
}

const onAddToChat = vi.fn();
const page = () => (
  <ContentTranslationScope environmentId={environmentId} subject={detail.url} className="">
    <PullRequestSummaryTab
      scrollerRef={() => {}}
      environmentId={environmentId}
      threadRef={null}
      reference={detail}
      detail={detail}
      observedAt={detail.observedAt}
      activityPending={false}
      activityError={null}
      onRefresh={() => {}}
      onAddToChat={onAddToChat}
    />
  </ContentTranslationScope>
);

it("asks for nothing while automatic translation is off, until a text's Translate is clicked", async () => {
  setup({ automatic: false });
  await using screen = await render(page());
  await expect.element(screen.getByText(REMARK)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Translate" }).first()).toBeVisible();
  expect(state.translate).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Translate" }).first());
  await expect.element(screen.getByText(LEAD_JA)).toBeVisible();
  expect(state.translate).toHaveBeenCalledTimes(1);
  expect(state.translate.mock.calls[0]![0].input).toMatchObject({
    text: BODY,
    trigger: "manual",
    targetLanguage: "ja",
    subject: detail.url,
  });
  await expect.element(screen.getByText(REMARK)).toBeVisible();
});

it("adds nothing on an environment that cannot translate", async () => {
  setup({ automatic: true });
  state.supported = false;
  await using screen = await render(page());
  await expect.element(screen.getByText(REMARK)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Translate" })).not.toBeInTheDocument();
  expect(state.translate).not.toHaveBeenCalled();
});

it("translates what is in view once and returns to the original", async () => {
  setup({ automatic: true });
  {
    await using screen = await render(page());
    await expect.element(screen.getByText(REMARK_JA)).toBeVisible();
    await expect.element(screen.getByText("Translated").first()).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show original" }).first());
    await expect.element(screen.getByText(LEAD)).toBeVisible();
    await expect.element(screen.getByText(REMARK_JA)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show translation" }));
    await expect.element(screen.getByText(LEAD_JA)).toBeVisible();
  }
  await using screen = await render(page());
  await expect.element(screen.getByText(REMARK_JA)).toBeVisible();
  expect(state.translate).toHaveBeenCalledTimes(2);
});

it("keeps the original readable while waiting and after a failure", async () => {
  setup({ automatic: true });
  const waiting = Promise.withResolvers<unknown>();
  state.translate.mockReturnValue(waiting.promise);
  await using screen = await render(page());
  await expect.element(screen.getByText("Translating…").first()).toBeVisible();
  await expect.element(screen.getByText(REMARK)).toBeVisible();

  await act(async () =>
    waiting.resolve({
      _tag: "Failure",
      cause: Cause.fail(
        new TextGenerationError({
          operation: "generateContentTranslation",
          detail: "Usage limit reached.",
        }),
      ),
    }),
  );
  await expect
    .element(screen.getByText("Could not translate: Usage limit reached.").first())
    .toBeVisible();
  await expect.element(screen.getByText(REMARK)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Try again" }).first()).toBeVisible();
});

it("edits, ticks, and hands to the chat the original while a translation is shown", async () => {
  setup({ automatic: true });
  onAddToChat.mockReset();
  await using screen = await render(page());
  await expect.element(screen.getByText(REMARK_JA)).toBeVisible();
  await expect.element(screen.getByText("手で確かめる")).toBeVisible();

  // The translation's offsets are not the original's, so its boxes cannot be ticked.
  const box = () => screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(box().disabled).toBe(true);

  await userEvent.click(screen.getByRole("button", { name: "Add to chat" }));
  expect(onAddToChat).toHaveBeenCalledWith({ kind: "comment", comment });

  await userEvent.click(screen.getByRole("button", { name: "Edit description" }));
  const editor = screen.container.querySelector("textarea")!;
  expect(editor.value).toBe(BODY);
  await userEvent.fill(editor, `${BODY}!`);
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(state.update).toHaveBeenCalledWith({
    environmentId,
    input: expect.objectContaining({ body: `${BODY}!` }),
  });
});
