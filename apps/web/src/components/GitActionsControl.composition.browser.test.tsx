import "../index.css";

import {
  EnvironmentId,
  SourceControlProviderKind,
  ThreadId,
  type VcsStatusResult,
} from "@t3tools/contracts";
import {
  EMPTY_VCS_ACTION_STATE,
  type RunVcsStackedActionInput,
} from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { toastManager } from "./ui/toast";
import { appAtomRegistry, AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { vcsActionManager } from "~/state/vcs";
import { CommitDialogDraftsContext, createCommitDialogDrafts } from "./commitDialogDrafts";
import { GitActionsControl, PublishRepositoryDialog } from "./GitActionsControl";

const publish = vi.hoisted(() => ({ run: vi.fn() }));
const editor = vi.hoisted(() => ({ open: vi.fn() }));
const commit = vi.hoisted(() => ({
  status: undefined as VcsStatusResult | undefined,
  run: vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/editorPreferences", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/editorPreferences")>()),
  useOpenInPreferredEditor: () => editor.open,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      ...commit.status,
      sources: [],
      versionControlSystems: [],
      sourceControlProviders: [["github", "GitHub"] as const, ["gitlab", "GitLab"] as const].map(
        ([kind, label]) => ({
          kind: SourceControlProviderKind.make(kind),
          label,
          status: "available",
          version: Option.none(),
          installHint: `Install ${label}`,
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        }),
      ),
    },
  }),
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: commit.run }),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  commit.status = undefined;
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("keeps composition Enter in the repository path from publishing", async () => {
  setup();
  await using _screen = await render(
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={undefined}
    />,
  );
  await page.getByRole("button", { name: "Next" }).click();
  const path = page.getByRole("textbox", { name: "Repository" });
  await expect.element(path).toHaveFocus();
  await path.fill("octo/repo");

  for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      ...nativeEvent,
      bubbles: true,
      cancelable: true,
    });
    await act(() => path.element().dispatchEvent(event));
    expect(publish.run).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  }

  await userEvent.keyboard("{Enter}");
  expect(publish.run).toHaveBeenCalledOnce();
});

it("keeps the submitted provider in the publish summary", async () => {
  setup();
  const published = Promise.withResolvers<unknown>();
  publish.run.mockReturnValue(published.promise);
  let offeredProviders = { gitlab: true };
  const ui = () => (
    <PublishRepositoryDialog
      open
      onOpenChange={() => {}}
      environmentId={null}
      threadRef={null}
      gitCwd="/repo"
      offeredProviders={offeredProviders}
    />
  );
  await using screen = await render(ui());
  await page.getByRole("radio", { name: "GitLab", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("demo/new-repository");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  expect(publish.run).toHaveBeenCalledWith(expect.objectContaining({ provider: "gitlab" }));
  offeredProviders = { gitlab: false };
  await screen.rerender(ui());

  const url = "https://gitlab.invalid/demo/new-repository";
  await act(async () => {
    published.resolve(
      AsyncResult.success({
        repository: { provider: "gitlab", nameWithOwner: "demo/new-repository", url, sshUrl: url },
        remoteName: "origin",
        remoteUrl: url,
        branch: "main",
        status: "pushed",
      }),
    );
    await published.promise;
  });
  await expect.element(page.getByRole("heading", { name: "Repository published" })).toBeVisible();
  expect(page.getByText(/^main is now live on /).element().textContent).toBe(
    "main is now live on GitLab.",
  );
  await expect.element(page.getByRole("button", { name: "Open on GitLab" })).toBeVisible();
});

it("does not show a dismissed attempt's failure after reopening", async () => {
  setup();
  const attempt = Promise.withResolvers<AsyncResult.AsyncResult<never, Error>>();
  publish.run.mockReturnValue(attempt.promise);
  function Harness() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        <PublishRepositoryDialog
          open={open}
          onOpenChange={setOpen}
          environmentId={null}
          threadRef={null}
          gitCwd="/repo"
          offeredProviders={undefined}
        />
      </>
    );
  }
  await using _screen = await render(<Harness />);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("textbox", { name: "Repository" }).fill("octo/repo");
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  expect(publish.run).toHaveBeenCalledOnce();

  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await act(async () => {
    attempt.resolve(AsyncResult.failure(Cause.fail(new Error("Repository name was rejected"))));
    await attempt.promise;
  });

  await page.getByRole("button", { name: "Reopen" }).click();
  await page.getByRole("button", { name: "Next" }).click();
  await expect.element(page.getByRole("textbox", { name: "Repository" })).toBeVisible();
  expect(page.getByRole("alert").query()).toBeNull();
});

it("keeps edits to a retry selection when branch status arrives after the failure", async () => {
  const status: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: ["include.txt", "later.txt", "also-later.txt"].map((path) => ({
        path,
        insertions: 1,
        deletions: 0,
      })),
      insertions: 3,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  commit.status = status;
  commit.run.mockReset();
  commit.run.mockImplementation(async ({ actionId, onProgress }: RunVcsStackedActionInput) => {
    onProgress?.({
      actionId,
      cwd: "/repo",
      action: "commit",
      kind: "action_failed",
      phase: "commit",
      message: "Commit rejected",
      createdBranch: "feature/retry",
    });
    return AsyncResult.failure(Cause.fail(new Error("Commit rejected")));
  });
  const ui = () => (
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />
  );
  await using screen = await render(ui());
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
  };
  await openCommit();
  await page.getByRole("checkbox", { name: "Include later.txt", exact: true }).click();
  await act(() => {
    page
      .getByRole("button", { name: "Commit on new branch", exact: true })
      .element()
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(commit.run).toHaveBeenCalledOnce();

  await openCommit();
  await page.getByRole("checkbox", { name: "Include also-later.txt" }).click();
  commit.status = { ...status, refName: "feature/retry", isDefaultRef: false };
  await screen.rerender(ui());

  await expect
    .element(page.getByRole("checkbox", { name: "Include later.txt", exact: true }))
    .not.toBeChecked();
  await expect
    .element(page.getByRole("checkbox", { name: "Include also-later.txt" }))
    .not.toBeChecked();
});

const twoFileStatus: VcsStatusResult = {
  isRepo: true,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: "feature",
  hasWorkingTreeChanges: true,
  workingTree: {
    files: ["include.txt", "later.txt"].map((path) => ({ path, insertions: 1, deletions: 0 })),
    insertions: 2,
    deletions: 0,
  },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

function rowWithDrafts() {
  const drafts = createCommitDialogDrafts();
  // A new key stands for the details card remounting the row; null, for a closed card.
  return (row: string | null) => (
    <CommitDialogDraftsContext value={drafts}>
      {row === null ? null : (
        <GitActionsControl
          key={row}
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          target={{ key: "repo", cwd: "/repo", name: "Repo" }}
          showChanges={false}
        />
      )}
    </CommitDialogDraftsContext>
  );
}

async function openCommitFiles() {
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
}

it.each([
  { outcome: "succeeds", during: null },
  { outcome: "succeeds", during: "second" },
  { outcome: "fails", during: null },
  { outcome: "fails", during: "second" },
])(
  "settles the draft when a commit $outcome after its row was replaced by $during",
  async (test) => {
    commit.status = twoFileStatus;
    const finish = Promise.withResolvers<unknown>();
    commit.run.mockReset();
    commit.run.mockReturnValue(finish.promise);
    const ui = rowWithDrafts();
    await using screen = await render(ui("first"));
    await openCommitFiles();
    await page.getByRole("checkbox", { name: "Include later.txt" }).click();
    const message = page.getByPlaceholder("Leave empty to auto-generate");
    await message.fill("typed message");
    await page.getByRole("button", { name: "Commit", exact: true }).click();
    expect(commit.run).toHaveBeenCalledOnce();

    await screen.rerender(ui(test.during));
    await act(async () => {
      finish.resolve(
        test.outcome === "succeeds"
          ? AsyncResult.success({
              action: "commit",
              branch: { status: "skipped_not_requested" },
              commit: { status: "created" },
              push: { status: "skipped_not_requested" },
              pr: { status: "skipped_not_requested" },
              toast: { title: "Committed", cta: { kind: "none" } },
            })
          : AsyncResult.failure(Cause.fail(new Error("Commit rejected"))),
      );
      await finish.promise;
    });
    await screen.rerender(ui("second"));
    await openCommitFiles();
    const later = page.getByRole("checkbox", { name: "Include later.txt" });
    if (test.outcome === "succeeds") {
      await expect.element(later).toBeChecked();
      await expect.element(message).toHaveValue("");
    } else {
      await expect.element(later).not.toBeChecked();
      await expect.element(message).toHaveValue("typed message");
      // A failed commit is remembered past this test until it is retried or canceled.
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    }
  },
);

it.each([
  { returnsTo: "feature", keepsFiles: true },
  { returnsTo: "new", keepsFiles: true },
  { returnsTo: "other", keepsFiles: false },
])(
  "restores a commit that failed after you left the folder, back on branch $returnsTo",
  async ({ returnsTo, keepsFiles }) => {
    commit.status = twoFileStatus;
    const finish = Promise.withResolvers<void>();
    commit.run.mockReset();
    commit.run.mockImplementation(async ({ actionId, onProgress }: RunVcsStackedActionInput) => {
      await finish.promise;
      onProgress?.({
        actionId,
        cwd: "/repo",
        action: "commit",
        kind: "action_failed",
        phase: "commit",
        message: "Rejected by hook",
        ...(returnsTo === "new" ? { createdBranch: "new" } : {}),
      });
      return AsyncResult.failure(Cause.fail(new Error("Rejected by hook")));
    });
    const message = page.getByPlaceholder("Leave empty to auto-generate");
    const later = page.getByRole("checkbox", { name: "Include later.txt" });
    using toast = vi.spyOn(toastManager, "add");
    {
      await using _screen = await render(rowWithDrafts()("first"));
      await openCommitFiles();
      await later.click();
      await message.fill("Explain the change");
      await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
      expect(commit.run).toHaveBeenCalledOnce();
    }
    finish.resolve();
    await vi.waitFor(() => expect(toast).toHaveBeenCalled());

    // Another thread's panel has its own drafts.
    commit.status = { ...twoFileStatus, refName: returnsTo };
    await using _returned = await render(rowWithDrafts()("first"));
    await openCommitFiles();
    await expect.element(message).toHaveValue("Explain the change");
    if (keepsFiles) await expect.element(later).not.toBeChecked();
    else await expect.element(later).toBeChecked();

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(message).not.toBeInTheDocument();
    await openCommitFiles();
    await expect.element(message).toHaveValue("");
    await expect.element(later).toBeChecked();
  },
);

it.each([
  { settledBy: "commit", edited: false },
  { settledBy: "cancel", edited: false },
  { settledBy: "commit", edited: true },
])(
  "a failed commit settled by $settledBy in another thread leaves this one's draft (edited: $edited)",
  async ({ settledBy, edited }) => {
    commit.status = twoFileStatus;
    commit.run.mockReset();
    commit.run.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Rejected by hook"))),
    );
    commit.run.mockResolvedValueOnce(
      AsyncResult.success({
        action: "commit",
        branch: { status: "skipped_not_requested" },
        commit: { status: "created" },
        push: { status: "skipped_not_requested" },
        pr: { status: "skipped_not_requested" },
        toast: { title: "Committed", cta: { kind: "none" } },
      }),
    );
    const message = page.getByPlaceholder("Leave empty to auto-generate");
    const later = page.getByRole("checkbox", { name: "Include later.txt" });
    const commitButton = page.getByRole("button", { name: "Commit", exact: true });
    using toast = vi.spyOn(toastManager, "add");
    const thread = rowWithDrafts();
    {
      await using screen = await render(thread("first"));
      await openCommitFiles();
      await later.click();
      await message.fill("Explain the change");
      await commitButton.click();
      await vi.waitFor(() => expect(toast).toHaveBeenCalled());
      await openCommitFiles();
      await expect.element(message).toHaveValue("Explain the change");
      await expect.element(later).not.toBeChecked();
      if (edited) await message.fill("Explain it better");
      await screen.rerender(thread(null));
    }
    {
      await using _other = await render(rowWithDrafts()("first"));
      await openCommitFiles();
      await expect.element(message).toHaveValue("Explain the change");
      if (settledBy === "commit") await commitButton.click();
      else await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect.element(message).not.toBeInTheDocument();
      expect(commit.run).toHaveBeenCalledTimes(settledBy === "commit" ? 2 : 1);
    }

    await using _returned = await render(thread("second"));
    await openCommitFiles();
    await expect.element(message).toHaveValue(edited ? "Explain it better" : "");
    if (edited) await expect.element(later).not.toBeChecked();
    else await expect.element(later).toBeChecked();
  },
);

it("drops exclusions when the branch changed while the row was gone", async () => {
  commit.status = twoFileStatus;
  const ui = rowWithDrafts();
  await using screen = await render(ui("first"));
  await openCommitFiles();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await screen.rerender(ui(null));
  commit.status = { ...twoFileStatus, refName: "other" };
  await screen.rerender(ui("second"));
  await openCommitFiles();
  await expect.element(page.getByRole("checkbox", { name: "Include later.txt" })).toBeChecked();
});

it("includes or excludes a file from its row while editing the commit selection", async () => {
  commit.status = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "notes.txt", insertions: 3, deletions: 2 }],
      insertions: 3,
      deletions: 2,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  await using _screen = await render(
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />,
  );
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  const openFile = page.getByRole("button", { name: "Open notes.txt in editor" });
  await expect.element(openFile).toHaveAccessibleDescription("3 additions, 2 deletions");
  await expect.element(openFile).not.toHaveAttribute("aria-pressed");

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  const row = page.getByRole("button", { name: "Include notes.txt" });
  const checkbox = page.getByRole("checkbox", { name: "Include notes.txt" });
  await expect.element(row).toHaveAttribute("aria-pressed", "true");
  await row.click();
  await expect.element(checkbox).not.toBeChecked();
  await expect.element(row).toHaveAttribute("aria-pressed", "false");
  await expect.element(row).not.toHaveAttribute("aria-description");
  await row.click();
  await expect.element(checkbox).toBeChecked();
});

it("opens a changed file by its exact name in the editor", async () => {
  const files = ["report.txt:12", "report.txt:0", "report.txt:12-34", "~/foo.txt"];
  commit.status = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      rootPath: "/repo",
      files: files.map((path) => ({ path, insertions: 1, deletions: 0 })),
      insertions: files.length,
      deletions: 0,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  editor.open.mockReset();
  editor.open.mockResolvedValue(AsyncResult.success("vscode"));
  await using _screen = await render(
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />,
  );
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  for (const path of files) {
    await page.getByRole("button", { name: `Open ${path} in editor`, exact: true }).click();
  }
  expect(editor.open.mock.calls).toEqual(
    files.map((path) => [`/repo/${path}`, { exactPath: true }]),
  );
});

it("offers Cancel only while the running action can be stopped", async () => {
  commit.status = twoFileStatus;
  const environmentId = EnvironmentId.make("cancel-test");
  const state = vcsActionManager.stateAtom({ environmentId, cwd: "/repo" });
  const cancel = vi.fn();
  const running = {
    ...EMPTY_VCS_ACTION_STATE,
    isRunning: true,
    operation: "run_change_request",
    actionId: "push",
    action: "push",
    currentLabel: "Pushing...",
    currentPhaseLabel: "Pushing...",
  } as const;
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <GitActionsControl
        threadRef={{ environmentId, threadId: ThreadId.make("test") }}
        target={{ key: "repo", cwd: "/repo", name: "Repo" }}
        showChanges={false}
      />
    </AppAtomRegistryProvider>,
  );
  await act(() => appAtomRegistry.set(state, { ...running, cancel }));
  const button = page.getByRole("button", { name: "Cancel" });
  await button.click();
  expect(cancel).toHaveBeenCalledOnce();

  await act(() => appAtomRegistry.set(state, running));
  await expect.element(page.getByText("Pushing...")).toBeVisible();
  const label = page.getByText("Pushing...", { exact: true }).element();
  const spinner = label.parentElement!.querySelector("svg")!;
  const center = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.top + rect.height / 2;
  };
  expect(Math.abs(center(label) - center(spinner))).toBeLessThan(1);
  await expect.element(button).not.toBeInTheDocument();
  await act(() => appAtomRegistry.set(state, EMPTY_VCS_ACTION_STATE));
});

it.each([
  { phase: "commit", told: false },
  { phase: "push", told: true },
] as const)("a stop in the $phase phase says the push may have finished: $told", async (test) => {
  commit.status = {
    ...twoFileStatus,
    hasPrimaryRemote: true,
    hasUpstream: true,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    aheadCount: 1,
  };
  using toast = vi.spyOn(toastManager, "add");
  commit.run.mockReset();
  commit.run.mockImplementation(
    async ({ actionId, action, onProgress }: RunVcsStackedActionInput) => {
      onProgress?.({
        actionId,
        cwd: "/repo",
        action,
        kind: "phase_started",
        phase: test.phase,
        label: "Working...",
      });
      return AsyncResult.failure(Cause.interrupt());
    },
  );
  await using _screen = await render(
    <GitActionsControl
      threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
      target={{ key: "repo", cwd: "/repo", name: "Repo" }}
      showChanges={false}
    />,
  );
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Push", exact: true }).click();
  await vi.waitFor(() => expect(commit.run).toHaveBeenCalledOnce());
  await act(async () => {});
  expect(toast.mock.calls.map(([added]) => added.description)).toEqual(
    test.told ? ["The push may already have finished."] : [],
  );
});
