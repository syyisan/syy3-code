import type { Heading, Nodes, PhrasingContent } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { visitMarkdownLines } from "./markdownLines.ts";
import { exceedsMarkdownParseLimit } from "./markdownParseLimit.ts";

const planParser = unified().use(remarkParse).freeze();

function headingText(line: string): string | null {
  const heading = line.match(/^ {0,3}#{1,6}([ \t].*)?$/s);
  if (!heading) return null;
  const text = heading[1] ?? "";
  return text.replace(/[ \t]#+[ \t]*$/, "").trim();
}

function decodedHeading(node: PhrasingContent, source: string): string {
  if (node.type === "text") return node.value;
  const start = node.position?.start.offset ?? 0;
  const end = node.position?.end.offset ?? start;
  const original = source.slice(start, end);
  return "children" in node
    ? node.children.reduceRight((text, child) => {
        const childStart = (child.position?.start.offset ?? start) - start;
        const childEnd = (child.position?.end.offset ?? start) - start;
        return text.slice(0, childStart) + decodedHeading(child, source) + text.slice(childEnd);
      }, original)
    : original;
}

function isSelfContainedTitle(line: string): boolean {
  return !line.includes("[") && Boolean(headingText(line));
}

const PARSED_LINES = 64;

interface PlanHeading {
  /** Zero-based lines, both included. */
  readonly index: number;
  readonly end: number;
  /** Its text with Markdown escapes and character references decoded. */
  readonly decoded: () => string;
}

const parsedHeading = (node: Heading, source: string): string =>
  node.children.map((child) => decodedHeading(child, source)).join("");

/** Top-level headings read line by line, for a plan that would take too long to parse. */
function scannedHeadings(lines: readonly string[]): PlanHeading[] {
  const headings: PlanHeading[] = [];
  let index = 0;
  let offset = 0;
  let paragraphStart = -1;
  let previous = -1;
  let inComment = false;
  const add = (first: number, end: number) => {
    const source = lines.slice(first, end + 1).join("\n");
    headings.push({
      index: first,
      end,
      decoded: () => {
        const node = exceedsMarkdownParseLimit(source)
          ? undefined
          : planParser.parse(source).children[0];
        if (node?.type === "heading") return parsedHeading(node, source);
        return first === end ? (headingText(source) ?? "") : lines.slice(first, end).join("\n");
      },
    });
  };
  visitMarkdownLines(lines.join("\n"), (line, start, code, boundary, containerLine) => {
    while (offset < start) offset += lines[index++]!.length + 1;
    // Blank lines are not visited, and they end a paragraph.
    const open = previous === index - 1 ? paragraphStart : -1;
    previous = index;
    paragraphStart = -1;
    if (inComment || (!code && containerLine === undefined && /^ {0,3}<!--/.test(line))) {
      inComment = !line.includes("-->");
    } else if (containerLine !== undefined) {
      return;
    } else if (!code && headingText(line) !== null) {
      if (boundary === "around") add(index, index);
    } else if (open >= 0 && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
      // The visitor reads `---` as a rule even where it underlines a paragraph.
      add(open, index);
    } else if (!code) {
      paragraphStart = boundary === "start" ? index : open;
    }
  });
  return headings;
}

/**
 * The plan's top-level headings, at least through the block after the title. A plan is read again
 * for every streamed chunk, so it is parsed only as far as those: blocks above the last parsed line
 * are settled, and only a link reference in the title can need a later line.
 */
function readTopLevelHeadings(lines: readonly string[]): readonly PlanHeading[] {
  if (!lines.some((line) => /^ {0,3}(?:#|(?:=+|-+)[ \t]*$)/.test(line))) return [];
  const hasDefinition = lines.some((line) => line.includes("]:"));
  for (let count = PARSED_LINES; ; count *= 4) {
    const all = count >= lines.length;
    const source = (all ? lines : lines.slice(0, count)).join("\n");
    if (exceedsMarkdownParseLimit(source)) return scannedHeadings(lines);
    const headings = planParser.parse(source).children.flatMap((node) =>
      node.type === "heading" && node.position && (all || node.position.end.line < count)
        ? [
            {
              index: node.position.start.line - 1,
              end: node.position.end.line - 1,
              decoded: () => parsedHeading(node, source),
            },
          ]
        : [],
    );
    if (all) return headings;
    const title = headings.find(({ index, end }) =>
      lines.slice(index, end + 1).some((line) => headingText(line) !== ""),
    );
    if (!title) continue;
    const authored = lines.slice(title.index, title.end + 1).join("\n");
    // Two lines after the title's blank lines hold an underlined Summary.
    const after = lines.slice(title.end + 1, count).filter((line) => line.trim()).length;
    if (after > 2 && !(hasDefinition && authored.includes("["))) return headings;
  }
}

// A plan's card asks for its title, body and preview in turn.
let latest: { readonly source: string; readonly headings: readonly PlanHeading[] } | undefined;

function topLevelHeadings(lines: readonly string[]): readonly PlanHeading[] {
  // A lone title line is cheap, and must not push out the whole plan's headings.
  if (lines.length === 1) return readTopLevelHeadings(lines);
  const source = lines.join("\n");
  if (latest?.source !== source) latest = { source, headings: readTopLevelHeadings(lines) };
  return latest.headings;
}

function* planHeadings(lines: readonly string[]) {
  const titleLine = lines.findIndex((line) => !/^[ \t]*$/.test(line));
  const first = titleLine >= 0 ? (lines[titleLine] ?? "") : "";
  // Only link references can need later definitions in an ATX title. The body
  // handles ATX summaries itself, but an underlined Summary needs the parser.
  const titleOnly =
    titleLine >= 0 &&
    Boolean(headingText(first)) &&
    (!first.includes("[") || !lines.some((line) => line.includes("]:"))) &&
    lines
      .find((line, index) => index > titleLine && line.trim())
      ?.trim()
      .toLowerCase() !== "summary";
  const source = titleOnly ? lines.slice(0, titleLine + 1) : lines;
  for (const { index, end, decoded } of topLevelHeadings(source)) {
    const heading =
      end > index
        ? lines
            .slice(index, end)
            .map((line) => line.trim())
            .filter(Boolean)
            .join(" ")
        : headingText(lines[index] ?? "");
    if (heading) yield { index, end, text: heading, decoded };
  }
}

function firstPlanHeading(planMarkdown: string) {
  const markdown = planMarkdown.replace(/^\uFEFF/, "");
  const end = markdown.search(/[\r\n]/);
  const first = end < 0 ? markdown : markdown.slice(0, end);
  const source = isSelfContainedTitle(first) ? first : markdown.replace(/\r\n?/g, "\n");
  const [title] = planHeadings(source.split("\n"));
  return title;
}

/** Plain-text title with Markdown escapes and character references decoded. */
export function proposedPlanTitle(planMarkdown: string): string | null {
  const title = firstPlanHeading(planMarkdown);
  return (
    title
      ?.decoded()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ") || null
  );
}

/** The title as authored, for rendering as Markdown. */
export function proposedPlanTitleMarkdown(planMarkdown: string): string | null {
  return firstPlanHeading(planMarkdown)?.text ?? null;
}

/** The separator line is a zero-based index into the returned Markdown. */
export function displayedPlanMarkdown(planMarkdown: string): {
  markdown: string;
  separatorLine?: number;
} {
  const source = planMarkdown.replace(/^\uFEFF/, "");
  const trimmed = source.trimEnd();
  const lines = trimmed.split(/\r\n?|\n/);
  const [title, nextHeading] = planHeadings(trimmed === source ? lines : source.split(/\r\n?|\n/));
  let start = 0;
  let commentStart = -1;
  const preambleBlocks: Array<{ start: number; end: number }> = [];
  for (const line of lines) {
    if (commentStart < 0 && /^ {0,3}<!--/.test(line)) commentStart = start;
    if (commentStart < 0 && line.trim().length > 0 && headingText(line) !== "") break;
    let cursor = 0;
    while (commentStart >= 0) {
      const end = line.indexOf("-->", cursor);
      if (end < 0) break;
      const rest = line.slice(end + 3).trimStart();
      if (rest.startsWith("<!--") && rest.includes("-->", 4)) {
        cursor = line.length - rest.length;
        continue;
      }
      if (preambleBlocks.length > 0 || rest) {
        preambleBlocks.push({ start: commentStart, end: start + 1 });
      }
      commentStart = -1;
    }
    start += 1;
  }
  const firstPreambleBlock = preambleBlocks[0];
  if (!title && firstPreambleBlock) {
    return { markdown: lines.slice(firstPreambleBlock.start).join("\n") };
  }
  const contentStart = start;
  if (title) start = title.end + 1;
  while (lines[start]?.trim().length === 0) {
    start += 1;
  }
  if (headingText(lines[start] ?? "")?.toLowerCase() === "summary") {
    start += 1;
  } else if (nextHeading?.index === start && nextHeading.text.toLowerCase() === "summary") {
    start = nextHeading.end + 1;
  }
  while (lines[start]?.trim().length === 0) {
    start += 1;
  }
  const body = lines.slice(start).join("\n");
  if (title && title.index > contentStart) {
    const beforeLines = lines.slice(firstPreambleBlock?.start ?? contentStart, title.index);
    while (beforeLines.at(-1)?.trim() === "") beforeLines.pop();
    const before = beforeLines.join("\n");
    if (!body) return { markdown: before };
    // A link definition keeps adjacent lists separate even when mobile strips HTML comments.
    // Use a label absent from the plan so the definition cannot resolve an authored reference.
    const usedLabels = new Set(`${before}\n${body}`.match(/\d+/g));
    let label = 0;
    while (usedLabels.has(String(label))) label += 1;
    return {
      markdown: `${before}\n\n[${label}]: <>\n\n${body}`,
      separatorLine: before.split("\n").length + 1,
    };
  }
  if (!firstPreambleBlock) return { markdown: body };
  const preamble = preambleBlocks
    .map(({ start, end }) => lines.slice(start, end).join("\n"))
    .join("\n");
  return { markdown: body ? `${preamble}\n\n${body}` : preamble };
}

export function stripDisplayedPlanMarkdown(planMarkdown: string): string {
  return displayedPlanMarkdown(planMarkdown).markdown;
}

function scannedFenceOpenAfterLine(source: string, line: number): string | null {
  const cut = source.split("\n", line + 1).join("\n").length;
  let open: { readonly prefix: string; readonly fence: string } | null = null;
  visitMarkdownLines(source, (text, start, code) => {
    if (start > cut) {
      if (!code) open = null;
      return;
    }
    const [, prefix = "", fence = "", info = ""] =
      /^((?:[ \t>*+-]|\d{1,9}[.)])*)(`{3,}|~{3,})(.*)$/.exec(text) ?? [];
    if (!code) open = null;
    else if (open === null) open = fence ? { prefix, fence } : null;
    else if (fence.startsWith(open.fence) && !info.trim()) open = null;
  });
  const opened = open as { readonly prefix: string; readonly fence: string } | null;
  return opened && opened.prefix.replace(/[^\s>]/g, " ") + opened.fence;
}

/**
 * The fence that closes the code block still open after `line` (a zero-based index into
 * `markdown`, which uses "\n" line endings), or null when a cut there is outside fenced code.
 */
export function planCodeFenceOpenAfterLine(markdown: string, line: number): string | null {
  const lines = markdown.split("\n");
  // Block structure through `line` is settled by the next line, so later lines cannot change it.
  const source = lines.slice(0, line + 2).join("\n");
  if (exceedsMarkdownParseLimit(source)) return scannedFenceOpenAfterLine(source, line);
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
  return find(planParser.parse(source));
}
