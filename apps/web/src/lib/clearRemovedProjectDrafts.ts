import type { ScopedProjectRef } from "@t3tools/contracts";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { releaseComposerDraftUploads } from "./composerDraftUploads";
import { draftHasUnsentWork } from "./draftHasUnsentWork";

/** Clears a removed project's drafts, except unsent work. Returns the ids it cleared. */
export function clearRemovedProjectDrafts(projectRef: ScopedProjectRef): ReadonlySet<DraftId> {
  const store = useComposerDraftStore.getState();
  const cleared = new Set<DraftId>();
  for (const [key, draft] of Object.entries(store.draftThreadsByThreadKey)) {
    if (
      draft.environmentId !== projectRef.environmentId ||
      draft.projectId !== projectRef.projectId
    ) {
      continue;
    }
    const draftId = DraftId.make(key);
    // A draft without its project asks for another one before it can be sent.
    if (draft.promotedTo == null && draftHasUnsentWork(draftId)) continue;
    releaseComposerDraftUploads(draftId);
    store.clearDraftThread(draftId);
    cleared.add(draftId);
  }
  return cleared;
}
