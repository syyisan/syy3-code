import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { clearRemovedProjectDrafts } from "./clearRemovedProjectDrafts";

it("keeps a removed project's unsent prompt and clears only its empty drafts", () => {
  const environmentId = EnvironmentId.make("local");
  const removed = scopeProjectRef(environmentId, ProjectId.make("failed-clone"));
  const other = scopeProjectRef(environmentId, ProjectId.make("other"));
  const [written, empty, elsewhere] = ["written", "empty", "elsewhere"].map((id) =>
    DraftId.make(id),
  ) as [DraftId, DraftId, DraftId];
  const store = useComposerDraftStore.getState();
  store.setLogicalProjectDraftThreadId("removed-written", removed, written);
  store.setPrompt(written, "Plan the next project");
  store.setLogicalProjectDraftThreadId("removed-empty", removed, empty);
  store.setLogicalProjectDraftThreadId("other", other, elsewhere);

  expect([...clearRemovedProjectDrafts(removed)]).toEqual([empty]);

  const after = useComposerDraftStore.getState();
  expect(after.getComposerDraft(written)?.prompt).toBe("Plan the next project");
  expect(after.getDraftSession(written)).not.toBeNull();
  expect(after.getDraftSession(empty)).toBeNull();
  expect(after.getDraftSession(elsewhere)).not.toBeNull();
});
