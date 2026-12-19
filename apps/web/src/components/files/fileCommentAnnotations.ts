import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";

export interface FileCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  startLine: number;
  endLine: number;
  text: string;
}

export interface FileCommentAnnotationGroup {
  entries: FileCommentAnnotationEntry[];
}

export type FileCommentLineAnnotation = LineAnnotation<FileCommentAnnotationGroup>;

let fileCommentSequence = 0;

export function nextFileCommentId(): string {
  fileCommentSequence += 1;
  return `file-comment-${Date.now()}-${fileCommentSequence}`;
}

export function normalizeFileCommentRange(range: SelectedLineRange): {
  startLine: number;
  endLine: number;
} {
  return {
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  };
}

export function formatFileCommentRange(
  startLine: number,
  endLine: number,
  resolve: MessageResolver = m,
): string {
  return startLine === endLine
    ? `L${startLine}`
    : resolve(msg("L{start} to L{end}", { start: String(startLine), end: String(endLine) }));
}

export function remapFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
): FileCommentLineAnnotation[] {
  return annotations.map((annotation) => ({
    ...annotation,
    metadata: {
      entries: annotation.metadata.entries.map((entry) => {
        const lineCount = entry.endLine - entry.startLine;
        return {
          ...entry,
          endLine: annotation.lineNumber,
          startLine: Math.max(1, annotation.lineNumber - lineCount),
        };
      }),
    },
  }));
}

// Lone CR breaks lines too, as the editor and resolveRevealLine count them.
export function fileLineCount(contents: string): number {
  return contents.split(/\r\n|\r|\n/).length;
}

/** Moves a draft whose line is gone up to the file's last line, so its text stays in view. */
export function moveDraftsIntoFile(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
  lineCount: number,
): FileCommentLineAnnotation[] {
  const moved: FileCommentAnnotationEntry[] = [];
  const result = annotations.flatMap((annotation) => {
    if (annotation.lineNumber <= lineCount) return [annotation];
    const entries = annotation.metadata.entries.filter((entry) => {
      if (entry.kind !== "draft") return true;
      moved.push({ ...entry, startLine: Math.min(entry.startLine, lineCount), endLine: lineCount });
      return false;
    });
    return entries.length > 0 ? [{ ...annotation, metadata: { entries } }] : [];
  });
  if (moved.length === 0) return result;
  const last = result.findIndex((annotation) => annotation.lineNumber === lineCount);
  if (last < 0) return [...result, { lineNumber: lineCount, metadata: { entries: moved } }];
  return result.map((annotation, index) =>
    index === last
      ? {
          ...annotation,
          metadata: { entries: [...annotation.metadata.entries, ...moved] },
        }
      : annotation,
  );
}

/** Drafts and the comments still in the prompt; sent or removed ones are not shown or re-added. */
export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
): FileCommentAnnotationEntry[] {
  return entries.filter((entry) => entry.kind === "draft" || promptCommentIds.has(entry.id));
}
