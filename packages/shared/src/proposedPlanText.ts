function headingText(line: string): string | null {
  const heading = line.match(/^ {0,3}#{1,6}([ \t].*)?$/s);
  if (!heading) return null;
  const text = heading[1] ?? "";
  return text.replace(/[ \t]#+[ \t]*$/, "").trim();
}

export function proposedPlanTitle(planMarkdown: string): string | null {
  for (const line of planMarkdown.split(/\r\n?|\n/)) {
    const heading = headingText(line);
    if (heading) return heading;
  }
  return null;
}

export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
  const lines = planMarkdown.trimEnd().split(/\r\n?|\n/);
  let start = 0;
  const skipBlankLines = () => {
    while (lines[start]?.trim().length === 0) start += 1;
  };
  while (lines[start]?.trim().length === 0 || headingText(lines[start] ?? "") === "") start += 1;
  const hasTitle = Boolean(headingText(lines[start] ?? ""));
  if (hasTitle) start += 1;
  skipBlankLines();
  if (headingText(lines[start] ?? "")?.toLowerCase() === "summary") {
    start += 1;
  } else if (
    hasTitle &&
    /^ {0,3}summary[ \t]*$/i.test(lines[start] ?? "") &&
    /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[start + 1] ?? "")
  ) {
    start += 2;
  }
  skipBlankLines();
  return lines.slice(start).join("\n");
}
