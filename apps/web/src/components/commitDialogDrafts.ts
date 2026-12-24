import { createContext } from "react";

export interface CommitDialogDraft {
  readonly open: boolean;
  readonly message: string;
  readonly excludedFiles: ReadonlySet<string>;
  readonly editingFiles: boolean;
}

/** What each checkout's commit dialog holds, kept by an owner that outlives the Git actions row. */
export function createCommitDialogDrafts() {
  const drafts = new Map<string, CommitDialogDraft>();
  return {
    read: (checkoutKey: string) => drafts.get(checkoutKey),
    save: (checkoutKey: string, draft: CommitDialogDraft) => void drafts.set(checkoutKey, draft),
  };
}

export const CommitDialogDraftsContext = createContext<ReturnType<
  typeof createCommitDialogDrafts
> | null>(null);
