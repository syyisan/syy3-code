// Parse time grows faster than linearly with a text's length, with a paragraph's length for some text
// (such as repeated `<!--`), and with container depth. Past these, a parse would block the app or server.
const MAX_CHARS = 16_384;
const MAX_PARAGRAPH_CHARS = 8_192;
const MAX_DEPTH = 32;

const PARAGRAPH_END = /(?:\r\n?|\n)[ \t>]*(?=[\r\n])/g;
const CONTAINER_MARKERS =
  /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)]|\[\^[^\s[\]]{1,999}\]:)(?=[ \t\r\n]|$)))+/gm;
const MARKER = />|[^ \t>]+/g;

function hasLongParagraph(markdown: string) {
  if (markdown.length <= MAX_PARAGRAPH_CHARS) return false;
  let start = 0;
  for (const { index } of markdown.matchAll(PARAGRAPH_END)) {
    if (index - start > MAX_PARAGRAPH_CHARS) return true;
    start = index;
  }
  return markdown.length - start > MAX_PARAGRAPH_CHARS;
}

function hasDeepContainers(markdown: string) {
  for (const [prefix] of markdown.matchAll(CONTAINER_MARKERS)) {
    const markers = prefix.match(MARKER)?.length ?? 0;
    // A marker's indentation continues the containers opened on lines above, at least two columns each.
    const columns = prefix.replace(/[^ \t]/g, "").replace(/\t/g, "    ").length;
    if (markers + Math.max(0, columns - (markers - 1)) / 2 > MAX_DEPTH) return true;
  }
  return false;
}

/** Whether parsing the Markdown could take too long, so callers read it line by line instead. */
export function exceedsMarkdownParseLimit(markdown: string): boolean {
  return markdown.length > MAX_CHARS || hasLongParagraph(markdown) || hasDeepContainers(markdown);
}
