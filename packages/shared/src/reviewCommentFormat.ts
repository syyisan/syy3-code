import { COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS } from "@t3tools/contracts";

export const FILE_COMMENT_SECTION_TITLE = "File comment";
const FILE_EXCERPT_SECTION_TITLE = "File excerpt";

// Matches ReviewCommentContextRecord schema limits in @t3tools/contracts.
const REVIEW_COMMENT_SECTION_ID_MAX_CHARS = 4_096;
const REVIEW_COMMENT_FENCE_LANGUAGE_MAX_CHARS = 64;

function sliceSurrogateSafe(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function clampReviewCommentSectionId(sectionId: string): string {
  return sliceSurrogateSafe(sectionId, REVIEW_COMMENT_SECTION_ID_MAX_CHARS);
}

export function clampReviewCommentShortString(value: string): string {
  return sliceSurrogateSafe(value, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
}

export function clampReviewCommentFenceLanguage(language: string): string {
  return sliceSurrogateSafe(language, REVIEW_COMMENT_FENCE_LANGUAGE_MAX_CHARS);
}

export function isFileReviewSectionId(sectionId: string): boolean {
  return sectionId.startsWith("file:");
}

export function isFileQuoteReviewComment(comment: {
  readonly sectionId: string;
  readonly text: string;
}): boolean {
  return isFileReviewSectionId(comment.sectionId) && comment.text.trim().length === 0;
}

export function resolveReviewCommentSectionTitle(comment: {
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly text: string;
}): string {
  if (
    isFileReviewSectionId(comment.sectionId) &&
    comment.sectionTitle === FILE_COMMENT_SECTION_TITLE
  ) {
    return comment.text.trim().length > 0 ? FILE_COMMENT_SECTION_TITLE : FILE_EXCERPT_SECTION_TITLE;
  }
  return comment.sectionTitle;
}

export function inferReviewCommentFenceLanguage(filePath: string): string {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const fileName = normalizedPath.slice(normalizedPath.lastIndexOf("/") + 1).toLowerCase();
  const extensionIndex = fileName.lastIndexOf(".");
  let rawLanguage = "text";
  if (extensionIndex > 0 && extensionIndex < fileName.length - 1) {
    rawLanguage = fileName.slice(extensionIndex + 1);
  } else if (fileName.startsWith(".") && fileName.length > 1) {
    rawLanguage = fileName.slice(1);
  }
  if (/[\s`]/.test(rawLanguage)) {
    return "text";
  }
  return clampReviewCommentFenceLanguage(rawLanguage) || "text";
}

const PULL_REQUEST_GENERATED_ID_PREFIXES = [
  "pull-request-context",
  "pull-request-finding",
  "pull-request-guide-stop",
  "pr-comment",
  "pr-reference",
] as const;

const PULL_REQUEST_USER_SELECTION_ID_PREFIX = "pull-request-selection";

function hasProducerIdPrefix(id: string, prefix: string): boolean {
  return id.startsWith(`${prefix}:`) || id.startsWith(`${prefix}-`);
}

/**
 * Whether a review comment's text was typed by the user rather than generated from PR metadata,
 * a review guide stop, or an imported PR review comment.
 */
export function isUserAuthoredReviewComment(comment: {
  readonly id?: string | undefined;
  readonly contextId?: string | undefined;
  readonly sectionId: string;
  readonly diff: string;
  readonly pullRequest?: unknown;
}): boolean {
  if (comment.pullRequest !== undefined) return false;
  if (!comment.sectionId.startsWith("pull-request:")) return true;
  const rawId = comment.id ?? comment.contextId ?? "";
  const normalizedId = rawId.startsWith("review-comment_")
    ? rawId.slice("review-comment_".length)
    : rawId;
  if (
    PULL_REQUEST_GENERATED_ID_PREFIXES.some((prefix) => hasProducerIdPrefix(normalizedId, prefix))
  ) {
    return false;
  }
  if (hasProducerIdPrefix(normalizedId, PULL_REQUEST_USER_SELECTION_ID_PREFIX)) {
    return true;
  }
  return comment.diff.trim().length > 0;
}
