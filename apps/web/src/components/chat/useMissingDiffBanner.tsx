import { findUnrecordedLatestTurn } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { FileDiffIcon } from "lucide-react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const DismissedTurnSchema = Schema.NullOr(Schema.Number);

/**
 * Says why turns have no diff and no way to revert files. A folder without Git says so once per
 * folder; a turn whose snapshot failed says so until dismissed or until a turn is recorded again.
 */
export function useMissingDiffBannerItem(input: {
  /** The folder the thread works in, when it is known to have no Git at all. */
  readonly folderWithoutGit: string | null;
  readonly environmentId: string;
  readonly threadKey: string;
  readonly checkpoints: OrchestrationV2ThreadProjection["checkpoints"] | undefined;
  readonly checkpointScopes: OrchestrationV2ThreadProjection["checkpointScopes"] | undefined;
}): ComposerBannerStackItem | null {
  const { folderWithoutGit, checkpoints, checkpointScopes } = input;
  const gt = useGT();
  const [folderDismissed, setFolderDismissed] = useLocalStorage(
    `t3code:no-git-notice-dismissed:${input.environmentId}:${folderWithoutGit ?? ""}`,
    false,
    Schema.Boolean,
  );
  const [dismissedTurn, setDismissedTurn] = useLocalStorage(
    `t3code:missing-diff-notice-dismissed:${input.threadKey}`,
    null,
    DismissedTurnSchema,
  );
  if (folderWithoutGit !== null) {
    if (folderDismissed) return null;
    return {
      id: "folder-without-git",
      variant: "info",
      icon: <FileDiffIcon />,
      title: gt("No diffs in this folder"),
      description: gt(
        "It is not a Git repository, so changes made by the agent cannot be shown as a diff or reverted.",
      ),
      dismissLabel: gt("Dismiss notice about missing diffs"),
      onDismiss: () => setFolderDismissed(true),
    };
  }
  const turn =
    checkpoints && checkpointScopes
      ? findUnrecordedLatestTurn({ checkpoints, checkpointScopes }, dismissedTurn)
      : null;
  if (turn === null) return null;
  return {
    id: "unrecorded-turn",
    variant: "warning",
    icon: <FileDiffIcon />,
    title: gt("The last turn has no diff"),
    description: gt(
      "The state of the files could not be recorded in time, so the changes in this turn cannot be shown or reverted. The files keep their changes.",
    ),
    dismissLabel: gt("Dismiss notice about missing diffs"),
    onDismiss: () => setDismissedTurn(turn),
  };
}
