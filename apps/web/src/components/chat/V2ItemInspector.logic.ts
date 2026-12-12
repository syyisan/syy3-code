/** The row label is the file's path or its workspace-relative tail, so the row names the file. */
export function labelNamesFile(label: string, filePath: string): boolean {
  const text = label.trim().replaceAll("\\", "/");
  const path = filePath.replaceAll("\\", "/");
  return text.length > 0 && (path === text || path.endsWith(`/${text}`));
}
