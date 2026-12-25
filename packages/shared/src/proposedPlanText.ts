import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

const planParser = unified().use(remarkParse).freeze();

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

/**
 * The fence that closes the code block still open after `line` (a zero-based index into
 * `markdown`, which uses "\n" line endings), or null when a cut there is outside fenced code.
 */
export function planCodeFenceOpenAfterLine(markdown: string, line: number): string | null {
  const lines = markdown.split("\n");
  const find = (node: Nodes): string | null => {
    const start = node.position?.start;
    const end = node.position?.end;
    if (!start || !end || start.line - 1 > line || end.line - 1 <= line) return null;
    if (node.type === "code") {
      // Container markers before the opener become the indent that keeps the closer inside them.
      const opener = lines[start.line - 1] ?? "";
      const marker = /^(?:`{3,}|~{3,})/.exec(opener.slice(start.column - 1))?.[0];
      return marker ? opener.slice(0, start.column - 1).replace(/[^\s>]/g, " ") + marker : null;
    }
    if (!("children" in node)) return null;
    for (const child of node.children) {
      const fence = find(child);
      if (fence !== null) return fence;
    }
    return null;
  };
  // Block structure through `line` is settled by the next line, so later lines cannot change it.
  return find(planParser.parse(lines.slice(0, line + 2).join("\n")));
}
