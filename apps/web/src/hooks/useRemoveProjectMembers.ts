import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import { mapAtomCommandResult, settlePromise } from "@t3tools/client-runtime/state/runtime";
import { shellSnapshotSequence } from "@t3tools/client-runtime/state/shell";
import {
  pastedSecretReferenceFiles,
  removePastedSecretReferences,
} from "@t3tools/client-runtime/secret-request";
import { msg, useGT } from "gt-react";

import { forgetComposerDraftEditorState } from "../components/chat/composerDraftHistoryCache";
import { toastManager } from "../components/ui/toast";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { m as resolveMessage } from "../i18n/messages";
import { releaseProjectDraftUploads } from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { SidebarProjectGroupMember, SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { readThreadShells, waitForProjectRemoval } from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { projectEnvironment } from "../state/projects";
import { environmentShell } from "../state/shell";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  checkProjectAccess,
  checkProjectConnection,
  reportProjectFailure,
} from "./useProjectGroupUpdate";

/** A saved key's file stays on its machine, so a draft leaving that machine drops the key. */
function removeSavedKeys(draftId: DraftId, environmentLabel: string | null) {
  // Undo in the moved draft must not bring a reference back, even one deleted before the move.
  forgetComposerDraftEditorState(draftId);
  const drafts = useComposerDraftStore.getState();
  const prompt = drafts.getComposerDraft(draftId)?.prompt ?? "";
  const keys = pastedSecretReferenceFiles(prompt);
  if (keys.length === 0) return;
  drafts.setPrompt(draftId, removePastedSecretReferences(prompt));
  const names = [...new Set(keys.map((key) => key.name))].join(", ");
  toastManager.add({
    type: "warning",
    title: resolveMessage(msg("Saved keys were removed from a moved draft")),
    description:
      environmentLabel === null
        ? resolveMessage(
            msg("{names} stayed on the previous machine. Add them again before you send.", {
              names,
            }),
          )
        : resolveMessage(
            msg("{names} stayed on {environment}. Add them again before you send.", {
              names,
              environment: environmentLabel,
            }),
          ),
  });
}

/**
 * Confirms, then removes `members` of `group`, which may be one machine's part of `allMembers`.
 * Resolves true once nothing of the project is left.
 */
export function useRemoveProjectMembers() {
  const gt = useGT();
  const deleteProject = useOrchestrationCommand(projectEnvironment.delete, {
    reportFailure: false,
  });

  return async (
    members: ReadonlyArray<SidebarProjectGroupMember>,
    group: Pick<SidebarProjectSnapshot, "displayName" | "memberProjects">,
    allMembers: ReadonlyArray<SidebarProjectGroupMember>,
  ): Promise<boolean> => {
    if (checkProjectAccess(members, gt("Failed to remove project"))) return false;
    const api = readLocalApi();
    if (!api) return false;

    const hasOtherMembers = group.memberProjects.length < allMembers.length;
    const threads = readThreadShells();
    const { projectThreads, isWholeGroup, confirmationMessage, confirmedThreads, draftMoves } =
      planProjectRemoval(
        {
          members,
          groupMemberCount: group.memberProjects.length,
          hasOtherMembers,
          checkouts: allMembers,
          displayName: group.displayName,
          threads,
          unloadedThreadCount: readUnloadedThreadCount(members, threads),
          snapshotSequence: (environmentId) =>
            shellSnapshotSequence(
              appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)),
            ),
        },
        resolveMessage,
      );
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(confirmationMessage, { variant: "destructive" }),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return false;
    if (checkProjectAccess(members, gt("Failed to remove project"))) return false;
    if (checkProjectConnection(members, gt("Failed to remove project"))) return false;

    const draftStore = useComposerDraftStore.getState();
    const removed: SidebarProjectGroupMember[] = [];
    for (const member of members) {
      if (checkProjectAccess([member], gt("Failed to remove project"))) break;
      const result = mapAtomCommandResult(
        await deleteProject({
          environmentId: member.environmentId,
          input: {
            projectId: member.id,
            force: true,
            ...confirmedThreads(member),
          },
        }),
        () => undefined,
      );
      if (result._tag === "Failure") {
        reportProjectFailure(gt('Failed to remove "{title}"', { title: member.title }), result);
        break;
      }
      removed.push(member);
      await waitForProjectRemoval(scopeProjectRef(member.environmentId, member.id));
    }
    for (const { from: member, to: remainingMember } of draftMoves(removed)) {
      const projectRef = scopeProjectRef(member.environmentId, member.id);
      // A checkout holds its ordinary draft plus one draft per thread group; move them all.
      if (remainingMember) {
        const drafts = Object.entries(useComposerDraftStore.getState().draftThreadsByThreadKey);
        for (const [draftId, draft] of drafts) {
          if (draft.environmentId !== member.environmentId || draft.projectId !== member.id) {
            continue;
          }
          if (draft.promotedTo) continue;
          if (remainingMember.environmentId !== member.environmentId) {
            removeSavedKeys(DraftId.make(draftId), member.environmentLabel);
          }
          draftStore.setDraftThreadContext(DraftId.make(draftId), {
            projectRef: scopeProjectRef(remainingMember.environmentId, remainingMember.id),
            environmentSelection: "manual",
            loadBalancedEnvironmentId: null,
          });
        }
      }
      releaseProjectDraftUploads(
        projectRef,
        projectThreads.flatMap((thread) =>
          thread.environmentId === member.environmentId && thread.projectId === member.id
            ? [scopeThreadRef(thread.environmentId, thread.id)]
            : [],
        ),
      );
      draftStore.clearProjectDraftThreadId(projectRef);
    }

    return removed.length === members.length && isWholeGroup && !hasOtherMembers;
  };
}
