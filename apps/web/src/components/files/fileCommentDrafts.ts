import type { ScopedThreadRef } from "@t3tools/contracts";

import type {
  FileCommentAnnotationEntry,
  FileCommentLineAnnotation,
} from "./fileCommentAnnotations";

// An unsent file comment lives in the editor surface, which unmounts whenever another file or
// panel tab is shown. Its text stays here so returning to the file brings the form back.
const drafts = new Map<string, FileCommentAnnotationEntry>();

export function fileCommentDraftKey(
  threadRef: ScopedThreadRef,
  cwd: string,
  relativePath: string,
): string {
  return JSON.stringify([threadRef.environmentId, threadRef.threadId, cwd, relativePath]);
}

export function saveFileCommentDraft(key: string, draft: FileCommentAnnotationEntry): void {
  if (draft.text.trim().length === 0) drafts.delete(key);
  else drafts.set(key, draft);
}

export function moveFileCommentDraft(
  key: string,
  { id, startLine, endLine }: FileCommentAnnotationEntry,
): void {
  const draft = drafts.get(key);
  if (draft?.id === id) drafts.set(key, { ...draft, startLine, endLine });
}

export function clearFileCommentDraft(key: string): void {
  drafts.delete(key);
}

export function readFileCommentDraft(key: string): FileCommentAnnotationEntry | undefined {
  return drafts.get(key);
}

/** The file may have shrunk while it was hidden, so the form moves up to a line that still exists. */
export function restoreFileCommentDraft(
  key: string,
  lineCount: number,
): FileCommentLineAnnotation[] {
  const draft = drafts.get(key);
  if (!draft) return [];
  const endLine = Math.min(draft.endLine, lineCount);
  const entry = { ...draft, startLine: Math.min(draft.startLine, endLine), endLine };
  drafts.set(key, entry);
  return [{ lineNumber: endLine, metadata: { entries: [entry] } }];
}
