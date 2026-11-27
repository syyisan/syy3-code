import type { OrchestrationV2FileChangeDetail, OrchestrationV2TurnItem } from "@t3tools/contracts";
import { isHostPath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { collectToolFilePaths } from "@t3tools/shared/toolActivity";

import { formatWorkspaceRelativePath } from "../../filePathDisplay";

export function fileReadNotFoundText(
  item: OrchestrationV2TurnItem,
  output: string | null,
  cwd: string | undefined,
): string | null {
  if (item.type !== "dynamic_tool" || item.status !== "failed") return null;
  const match = /^(File not found:)[ \t]*([^\r\n]+)$/.exec(output?.trim() ?? "");
  const path = match?.[2]?.trim();
  if (!match || !path) return null;
  if (isHostPath(path)) return `${match[1]} ${path}`;

  const paths = collectToolFilePaths({ input: item.input });
  const [inputPath] = paths;
  const relative = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const absoluteInput =
    paths.length === 1 &&
    inputPath &&
    isHostPath(inputPath) &&
    inputPath.replaceAll("\\", "/").endsWith(`/${relative}`)
      ? inputPath
      : undefined;
  const resolvedPath = absoluteInput ?? (cwd ? resolveWorkspaceFilePath(path, cwd) : path);
  return `${match[1]} ${resolvedPath}`;
}

/** The row label names the file by its path or a tail, optionally wrapped in localized text. */
export function labelNamesFile(label: string, filePath: string): boolean {
  const text = ` ${label.trim().replaceAll("\\", "/")} `;
  const path = filePath.replaceAll("\\", "/");
  for (let start = 0; start < path.length;) {
    if (text.includes(` ${path.slice(start)} `)) return true;
    const slash = path.indexOf("/", start);
    if (slash === -1) break;
    start = slash + 1;
  }
  return false;
}

export function formatFileChangeLine(
  change: OrchestrationV2FileChangeDetail,
  workspaceRoot: string | undefined,
): string {
  const path = formatWorkspaceRelativePath(change.path, workspaceRoot);
  const oldPath = change.oldPath
    ? `${formatWorkspaceRelativePath(change.oldPath, workspaceRoot)} → `
    : "";
  const fileType =
    change.fileType || change.mimeType
      ? ` (${[change.fileType, change.mimeType].filter(Boolean).join(", ")})`
      : "";
  return `${change.operation} ${oldPath}${path}${fileType}`;
}
