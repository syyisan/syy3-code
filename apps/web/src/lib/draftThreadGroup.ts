import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";

/**
 * The group a group draft's first send starts its thread in, under the group's current name.
 * Undefined when the draft has no group or the machine it sends to has Thread groups off.
 */
export function draftSendGroup(
  group: ThreadGroup | undefined,
  environmentId: EnvironmentId,
): ThreadGroup | undefined {
  if (!group || !readEnvironmentThreadGroupsEnabled(environmentId)) return undefined;
  const copies = readThreadShells().flatMap((thread) =>
    thread.group?.id === group.id ? [thread.group] : [],
  );
  // Loaded threads can miss members (older settled pages, machines still loading), so a group
  // with none loaded is kept; a dissolve here clears it from drafts instead.
  return copies.find((copy) => copy.icon) ?? copies[0] ?? group;
}

/** Turns this client's open drafts for a group it just dissolved into ordinary drafts. */
export function clearDraftGroup(groupId: string): void {
  const store = useComposerDraftStore.getState();
  for (const [draftId, draft] of Object.entries(store.draftThreadsByThreadKey)) {
    if (draft.group?.id !== groupId || draft.promotedTo != null) continue;
    store.setLogicalProjectDraftThreadId(
      draft.logicalProjectKey,
      scopeProjectRef(draft.environmentId, draft.projectId),
      draftId as DraftId,
      { group: null },
    );
  }
}
