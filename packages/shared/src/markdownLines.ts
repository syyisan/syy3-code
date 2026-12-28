// A backtick fence's info string cannot contain a backtick: "```a```" is a code span.
const FENCE_OPENER_PATTERN = /^(`{3,}(?![^`]*`)|~{3,})/;
const FENCE_CLOSER_PATTERN = /^(`{3,}|~{3,}) *$/;
const LIST_MARKER_PATTERN = /^(?:[-+*]|(\d{1,9})[.)])( +|$)/;
const THEMATIC_BREAK_PATTERN = /^([-*_]) *(?:\1 *){2,}$/;
const ATX_HEADING_PATTERN = /^#{1,6}(?: |$)/;
const SETEXT_UNDERLINE_PATTERN = /^(?:=+|-+) *$/;
// What ends a paragraph, so a line starting with one is never its lazy continuation.
const PARAGRAPH_INTERRUPTION_PATTERN =
  /^(?:>|`{3,}(?![^`]*`)|~{3,}|(?:[-+*]|\d{1,9}[.)])(?: |$)|#{1,6}(?: |$)|([-*_]) *(?:\1 *){2,}$)/;

const FOOTNOTE_DEFINITION_PATTERN = /^\[\^(?:\\[\\[\]]|\\(?![\\[\]])|[^ \t\r\n\\[\]]){1,999}\]: */;
const TABLE_DELIMITER_PATTERN = /^\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;

// Each level reads the rest of its line again, so what is nested deeper is read as text.
const MAX_CONTAINERS = 100;

const BLOCKQUOTE = 0;
// A recovered list block continues within the original code block's four-column prefix.
const RECOVERED_LIST_CODE = -4;

function tableColumnCount(row: string): number {
  const trimmed = row.trimEnd();
  let columns = 1;
  for (const match of trimmed.matchAll(/\\[\\|]|\|/g)) {
    if (match[0] === "|" && match.index > 0 && match.index < trimmed.length - 1) columns += 1;
  }
  return columns;
}

function isTableDelimiter(header: string, line: string): boolean {
  const first = line[0];
  if (first !== "|" && first !== ":" && first !== "-" && first !== " ") return false;
  return (
    header.trimEnd() !== "|" &&
    (line.includes("|") || line.includes(":")) &&
    TABLE_DELIMITER_PATTERN.test(line) &&
    tableColumnCount(line) === tableColumnCount(header)
  );
}

function expandMarkdownLine(line: string): string {
  const source = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!source.includes("\t")) return source;
  let column = 0;
  return source.replace(/\t|[^\t]+/g, (part) => {
    const expanded = part === "\t" ? " ".repeat(4 - (column % 4)) : part;
    column += expanded.length;
    return expanded;
  });
}

function markdownIndent(source: string, position: number): number {
  let indent = 0;
  while (source[position + indent] === " ") indent += 1;
  return indent;
}

function blockquoteContentStart(source: string, marker: number): number {
  return marker + (source[marker + 1] === " " ? 2 : 1);
}

function matchMarkdownContainers(
  source: string,
  containers: readonly number[],
  blankEndsItemAt = -1,
) {
  let position = 0;
  let matched = 0;
  for (const container of containers) {
    const indent = markdownIndent(source, position);
    const first = source[position + indent];
    if (container === BLOCKQUOTE) {
      if (indent > 3 || first !== ">") break;
      position = blockquoteContentStart(source, position + indent);
    } else if (first === undefined) {
      if (matched === blankEndsItemAt) break;
    } else if (indent >= Math.abs(container)) {
      position += Math.abs(container);
    } else {
      break;
    }
    matched += 1;
  }
  return { position, matched };
}

// List recovery prefixes the first line as prose. A table delimiter or a setext underline
// can still turn that first block into a table or heading, which the renderer leaves literal.
function recoveredListStartsWithParagraph(
  lines: readonly string[],
  index: number,
  header: string,
  containers: readonly number[],
): boolean {
  for (let next = index + 1; next < lines.length; next += 1) {
    const source = expandMarkdownLine(lines[next]!);
    const { position, matched } = matchMarkdownContainers(source, containers);
    if (matched < containers.length) break;
    const indent = markdownIndent(source, position);
    const content = source.slice(position + indent);
    if (!content || indent < 4) break;
    if (indent >= 8) continue;
    if (SETEXT_UNDERLINE_PATTERN.test(content)) return false;
    if (PARAGRAPH_INTERRUPTION_PATTERN.test(content) || FOOTNOTE_DEFINITION_PATTERN.test(content)) {
      break;
    }
    if (next === index + 1 && isTableDelimiter(`x ${header}`, content)) return false;
  }
  return true;
}

/**
 * Visits text and code lines. Blockquotes and list items are tracked line by line as
 * CommonMark nests them, because a fence closes only at its own container's indentation and ends
 * with that container. A full parse would be exact but costs about 100x this scan, which runs on
 * every streamed chunk.
 */
export function visitMarkdownLines(
  text: string,
  visit: (
    line: string,
    start: number,
    code: boolean,
    boundary?: "start" | "around",
    containerLine?: number,
  ) => void,
) {
  // Open containers, outermost first: blockquotes, indented content, and recovered list code.
  const containers: number[] = [];
  let fence: { marker: string; indented: boolean } | null = null;
  // Whether the previous line left a paragraph open, and whether indented code is still open:
  // micromark lets neither be interrupted by an empty list item or one not numbered 1.
  let paragraph = false;
  let indentedCode = false;
  // A table has a header candidate until its delimiter row opens the body.
  let table: { depth: number; header?: string } | undefined;
  // Depth of an item that has only its marker so far; a blank line next ends it.
  let emptyItemDepth = 0;
  let lineStart = 0;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    const previousTable = table;
    table = undefined;
    const start = lineStart;
    lineStart += line.length + 1;
    const source = expandMarkdownLine(line);
    const containerCount = containers.length;
    const prefix = matchMarkdownContainers(source, containers, emptyItemDepth - 1);
    const { matched } = prefix;
    let { position } = prefix;
    emptyItemDepth = 0;
    let indent = 0;
    let content = "";
    const readIndent = () => {
      indent = markdownIndent(source, position);
      content = source.slice(position + indent);
    };
    readIndent();

    if (fence) {
      if (matched === containers.length) {
        if (content === "") continue;
        // A fence written inside indented code ends with that code.
        if (!fence.indented || indent >= 4) {
          visit(line, start, true);
          if ((fence.indented || indent <= 3) && content[0] === fence.marker[0]) {
            const closer = FENCE_CLOSER_PATTERN.exec(content)?.[1];
            if (closer && closer.length >= fence.marker.length) {
              fence = null;
              paragraph = false;
            }
          }
          continue;
        }
      }
      fence = null;
      paragraph = false;
    }

    if (matched < containers.length) {
      if (
        paragraph &&
        content !== "" &&
        containers.lastIndexOf(RECOVERED_LIST_CODE) < matched &&
        (indent >= 4 ||
          (!PARAGRAPH_INTERRUPTION_PATTERN.test(content) &&
            !FOOTNOTE_DEFINITION_PATTERN.test(content)))
      ) {
        visit(line, start, false, undefined, index);
        continue;
      }
      containers.length = matched;
      paragraph = false;
      indentedCode = false;
    }
    // micromark decides this once per line, and not at all on a line that closed a container.
    const interrupts = paragraph || indentedCode;
    const closedContainer = matched < containerCount;

    for (;;) {
      if (content === "") {
        paragraph = false;
        break;
      }
      const first = content[0];
      const opener =
        first === "`" || first === "~" ? FENCE_OPENER_PATTERN.exec(content)?.[1] : undefined;
      if (indent >= 4) {
        if (!paragraph && !closedContainer) indentedCode = true;
        // Inside a paragraph, indented backticks are inline delimiters, not a fence.
        if (opener && !paragraph) {
          fence = { marker: opener, indented: true };
          visit(line, start, true);
        } else {
          visit(line, start, !paragraph);
        }
        break;
      }
      indentedCode = false;
      if (opener) {
        fence = { marker: opener, indented: false };
        visit(line, start, true);
        break;
      }
      const nests = containers.length < MAX_CONTAINERS;
      if (nests && first === ">") {
        containers.push(BLOCKQUOTE);
        position = blockquoteContentStart(source, position + indent);
        paragraph = false;
        readIndent();
        continue;
      }
      if (
        nests &&
        (first === "-" || first === "*" || first === "_") &&
        THEMATIC_BREAK_PATTERN.test(content)
      ) {
        // A rule holds no inline text, so it is blanked like code and ends labels like a blank line.
        visit(line, start, true);
        paragraph = false;
        break;
      }
      const footnote =
        nests && content.startsWith("[^") ? FOOTNOTE_DEFINITION_PATTERN.exec(content) : null;
      if (footnote) {
        containers.push(4);
        position += indent + footnote[0].length;
        paragraph = false;
        readIndent();
        continue;
      }
      const item =
        nests &&
        (first === "-" ||
          first === "+" ||
          first === "*" ||
          (first !== undefined && first >= "0" && first <= "9"))
          ? LIST_MARKER_PATTERN.exec(content)
          : null;
      const emptyItem = item?.[0].length === content.length;
      // Only a non-empty item, numbered 1 if ordered, starts a list in the middle of a block.
      if (
        item &&
        !(interrupts && (emptyItem || (item[1] !== undefined && Number(item[1]) !== 1)))
      ) {
        const padding = item[2]!.length;
        const width = item[0].length - padding + (emptyItem || padding > 4 ? 1 : padding);
        containers.push(indent + width);
        if (emptyItem) emptyItemDepth = containers.length;
        position += indent + width;
        paragraph = false;
        readIndent();
        // The renderer recovers same-line indented list code with whitespace left in its value.
        if (
          !emptyItem &&
          padding > 5 &&
          recoveredListStartsWithParagraph(lines, index, content, containers)
        ) {
          containers.push(RECOVERED_LIST_CODE);
          visit(line, start, false, "start");
          paragraph = true;
          break;
        }
        continue;
      }
      const heading =
        (first === "#" && ATX_HEADING_PATTERN.test(content)) ||
        (paragraph && (first === "=" || first === "-") && SETEXT_UNDERLINE_PATTERN.test(content));
      visit(
        line,
        start,
        false,
        heading ? "around" : paragraph ? undefined : "start",
        containers.length > 0 ? index : undefined,
      );
      if (heading) {
        paragraph = false;
      } else if (
        previousTable?.depth === containers.length &&
        !closedContainer &&
        (previousTable.header === undefined || isTableDelimiter(previousTable.header, content))
      ) {
        table = { depth: containers.length };
        paragraph = false;
      } else {
        table = { depth: containers.length, header: content };
        paragraph = true;
      }
      break;
    }
  }
}
