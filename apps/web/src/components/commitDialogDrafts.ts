import { createContext } from "react";

export interface CommitDialogDraft {
  readonly open: boolean;
  readonly message: string;
  readonly excludedFiles: ReadonlySet<string>;
  readonly editingFiles: boolean;
  /** The branch the exclusions were chosen on, undefined until its status loads. */
  readonly branch: string | null | undefined;
  /** A commit to a new branch with some files left out; null until the branch is known. */
  readonly featureCommit: { readonly createdBranch: string | null } | null;
  /** The failed commit this was filled from. Another thread on the folder can finish or cancel it. */
  readonly failedCommit: FailedCommit | null;
}

export type FailedCommit = Pick<
  CommitDialogDraft,
  "message" | "excludedFiles" | "branch" | "featureCommit"
>;

const EMPTY_DRAFT: CommitDialogDraft = {
  open: false,
  message: "",
  excludedFiles: new Set(),
  editingFiles: false,
  branch: undefined,
  featureCommit: null,
  failedCommit: null,
};

/**
 * What each checkout's commit dialog holds. The thread details panel owns one, because its card
 * remounts the Git actions row, and a commit can finish after the row that started it is gone.
 */
export function createCommitDialogDrafts() {
  const drafts = new Map<string, CommitDialogDraft>();
  const rows = new Map<string, number>();
  const listeners = new Set<() => void>();
  const read = (checkoutKey: string) => drafts.get(checkoutKey) ?? EMPTY_DRAFT;
  const update = (
    checkoutKey: string,
    change: (current: CommitDialogDraft) => Partial<CommitDialogDraft>,
  ) => {
    const current = read(checkoutKey);
    drafts.set(checkoutKey, { ...current, ...change(current) });
    for (const listener of listeners) listener();
  };
  return {
    read,
    update,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Closes the dialog with its row, unless another row takes over as the card changes form. */
    mountRow: (checkoutKey: string) => {
      rows.set(checkoutKey, (rows.get(checkoutKey) ?? 0) + 1);
      return () => {
        rows.set(checkoutKey, (rows.get(checkoutKey) ?? 1) - 1);
        // The replacement mounts later in the same synchronous React update.
        queueMicrotask(() => {
          if (rows.get(checkoutKey) === 0 && read(checkoutKey).open)
            update(checkoutKey, () => ({ open: false }));
        });
      };
    },
  };
}

export const CommitDialogDraftsContext = createContext<ReturnType<
  typeof createCommitDialogDrafts
> | null>(null);
