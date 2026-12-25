import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  type GitResolvePullRequestResult,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import type { ComposerHandleRef } from "~/composerHandleContext";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { gitEnvironment } from "~/state/git";
import { environmentProjects } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { vcsActionManager, vcsEnvironment } from "~/state/vcs";
import { act, render } from "../../test/render";
import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import { useComposerFocus } from "./chat/useComposerFocus";

it("keeps another caller's checkout failure out of the dialog", async () => {
  const target = { environmentId: EnvironmentId.make("checkout-error-test"), cwd: "/repo" };
  const failure = AsyncResult.failure(Cause.fail(new Error("Pull request #42 has local changes.")));
  const reply = Promise.withResolvers<typeof failure>();

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <PullRequestThreadDialog
        {...target}
        open
        initialReference={null}
        threadId={ThreadId.make("checkout-error-test")}
        onOpenChange={() => {}}
        onPrepared={() => {}}
      />
    </AppAtomRegistryProvider>,
  );

  const dialog = page.getByRole("dialog");
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const checkout = vcsActionManager.track(
    appAtomRegistry,
    target,
    { operation: "prepare_pull_request_thread", label: "Preparing pull request thread" },
    () => reply.promise,
  );
  await expect.element(cancel).toBeDisabled();
  await act(async () => {
    reply.resolve(failure);
    await checkout;
  });
  await expect.element(cancel).toBeEnabled();
  expect(dialog.getByText(/Failed to prepare .* request thread\./).query()).toBeNull();
});

it("keeps focus in the dialog when the branch selector opens it", async () => {
  const environmentId = EnvironmentId.make("pr-dialog-focus-env");
  const projectId = ProjectId.make("pr-dialog-focus-project");
  const threadId = ThreadId.make("pr-dialog-focus-thread");
  const draftId = DraftId.make("pr-dialog-focus-draft");
  const cwd = "/repo";
  const projectRef = scopeProjectRef(environmentId, projectId);
  const threadRef = scopeThreadRef(environmentId, threadId);

  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId,
    branch: "main",
    worktreePath: null,
    envMode: "worktree",
  });
  using _clearDraft = {
    [Symbol.dispose]() {
      useComposerDraftStore.getState().clearProjectDraftThreadId(projectRef);
      useComposerDraftStore.getState().clearDraftThread(threadRef);
    },
  };

  const sessionAtom = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope, AuthOrchestrationOperateScope],
    }),
  );
  const projectAtom = Atom.make({
    id: projectId,
    environmentId,
    title: "Demo Repo",
    workspaceRoot: cwd,
    scripts: [],
  });
  const statusAtom = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: true,
      refName: "main",
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  const refsAtom = Atom.make(
    AsyncResult.success({
      refs: [{ name: "main", current: true, isDefault: true }],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
    }),
  );
  const pendingResolution = Atom.make(
    AsyncResult.initial<GitResolvePullRequestResult, never>(true),
  );

  using _session = vi
    .spyOn(environmentSession, "sessionStateAtom")
    .mockReturnValue(sessionAtom as never);
  using _project = vi
    .spyOn(environmentProjects, "projectAtom")
    .mockReturnValue(projectAtom as never);
  using _status = vi.spyOn(vcsEnvironment, "status").mockReturnValue(statusAtom as never);
  using _listRefs = vi.spyOn(vcsEnvironment, "listRefs").mockReturnValue(refsAtom as never);
  using _resolve = vi
    .spyOn(gitEnvironment, "pullRequestResolution")
    .mockReturnValue(pendingResolution);

  function Harness() {
    const [prDialogRef, setPrDialogRef] = useState<string | null>(null);
    const composerInputRef = useRef<HTMLTextAreaElement>(null);
    const composerHandleRef = useRef({
      focusAtEnd: () => composerInputRef.current?.focus(),
    }) as ComposerHandleRef;
    const { scheduleComposerFocus } = useComposerFocus(composerHandleRef);

    return (
      <AppAtomRegistryProvider>
        <div className="pt-80">
          <textarea aria-label="Composer" ref={composerInputRef} />
          <BranchToolbarBranchSelector
            environmentId={environmentId}
            threadId={threadId}
            draftId={draftId}
            envLocked={false}
            effectiveEnvModeOverride="worktree"
            startFromOrigin={false}
            onStartFromOriginChange={() => {}}
            onCheckoutPullRequestRequest={(reference) => setPrDialogRef(reference)}
            onComposerFocusRequest={scheduleComposerFocus}
          />
        </div>
        <PullRequestThreadDialog
          environmentId={environmentId}
          cwd={cwd}
          open={prDialogRef !== null}
          initialReference={prDialogRef}
          threadId={threadId}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPrDialogRef(null);
          }}
          onPrepared={() => {}}
        />
      </AppAtomRegistryProvider>
    );
  }

  await using _screen = await render(<Harness />);

  await userEvent.click(page.getByRole("combobox", { name: /Branch:/ }));

  const searchInput = page.getByPlaceholder("Search refs...");
  await userEvent.fill(searchInput, "#123");
  await userEvent.click(page.getByRole("option", { name: /Checkout pull request/ }));

  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  const prInput = dialog.getByRole("textbox");
  await userEvent.keyboard("456");

  await expect.element(prInput).toHaveFocus();
  await expect.element(prInput).toHaveValue("456");
});
