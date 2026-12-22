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
