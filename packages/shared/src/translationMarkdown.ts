/**
 * Splits text into the pieces a model may rewrite and puts the answers back. Everything else, from
 * code and link targets to list markers and table pipes, is never handed over as editable text: it
 * stays in the source, or becomes a `⟦1⟧` placeholder inside a sentence. An answer that loses a
 * placeholder or adds markup is refused, and that piece keeps its original.
 */
import type { Nodes, Root } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { detectProseLanguage, matchProseLanguage } from "./proseLanguage.ts";
import { remarkEndAutolinksAtScriptPunctuation } from "./markdownScriptPunctuationAutolinks.ts";

export type TranslationFormat = "plain" | "markdown";

export interface TranslationPlan {
  /** The pieces to translate, in order, with `⟦n⟧` where something must stay as it is. */
  readonly units: ReadonlyArray<string>;
  /** Whether the answer to one piece can be used. */
  readonly accepts: (index: number, answer: string | null) => boolean;
  /** Null where a piece has no answer. Returns null when nothing usable came back. */
  readonly apply: (
    answers: ReadonlyArray<string | null>,
  ) => { readonly text: string; readonly complete: boolean } | null;
}

interface Placeholder {
  readonly raw: string;
  /** A link's `[` and `](url)`: the label between them is translated. HTML tags keep their order. */
  readonly kind: "opaque" | "open" | "close" | "html";
  /** Must not touch a letter: hosts would read it as part of the URL, mention, or reference. */
  readonly bounded: boolean;
}
type Piece = string | Placeholder;

interface Unit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly placeholders: ReadonlyArray<Placeholder>;
  /** What continues a line inside a quote or list item, such as `> `. Null keeps to one line. */
  readonly continuation: string | null;
  readonly tableCell: boolean;
  /** True inside an ATX heading or table cell, where leading list/quote markers cannot start a block. */
  readonly inlineOnly: boolean;
}

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough)
  .use(remarkEndAutolinksAtScriptPunctuation);

const parse = (markdown: string): Root | null => {
  try {
    return parser.runSync(parser.parse(markdown), markdown) as Root;
  } catch {
    return null;
  }
};

const MAX_INLINE_DEPTH = 64;
const maxAnswerLength = (unitText: string) => Math.max(unitText.length * 8, 16_000);

const MENTION_AND_REF_PATTERNS = [
  String.raw`(?<![\w@./-])@[A-Za-z0-9][\w-]*(?:/[\w.-]*\w)?`,
  String.raw`(?<![\w/.-])[\w.-]{1,100}/[\w.-]{1,100}[#!]\d+\b`,
  String.raw`(?<![\w#!&])[#!&]\d+\b`,
] as const;

const MENTION_OR_REFERENCE = new RegExp(MENTION_AND_REF_PATTERNS.join("|"), "gu");

// In running text: references, mentions, commits, issue keys, emoji codes, math, and identifiers.
const REFERENCE = new RegExp(
  [
    String.raw`[⟦⟧]`,
    String.raw`\$\$[^$]+\$\$`,
    String.raw`\$[^\s$](?:[^$\n]{0,200}[^\s$])?\$(?![\d$])`,
    ...MENTION_AND_REF_PATTERNS,
    String.raw`\b[A-Z][A-Z0-9]{1,20}-\d+\b`,
    String.raw`\b(?=[a-f]*\d)[0-9a-f]{7,40}\b`,
    String.raw`(?<![\w:]):[a-z0-9_+-]{1,50}:(?!\w)`,
    String.raw`(?<![\w-])--[a-z][\w-]*`,
    // Paths and file names, `snake_case`, `call()`, and `camelCase`.
    String.raw`(?<![\w./~-])(?:[\w.~-]{0,100}/)+[\w.-]{0,100}\w(?=[^\w]|$)`,
    String.raw`\b_*[A-Za-z0-9]{1,100}(?:_+[A-Za-z0-9]{1,100})+_*\b`,
    String.raw`\b\w[\w.]{0,100}\(\)`,
    String.raw`\b[a-z]{2,50}[A-Z]\w{0,100}\b`,
  ].join("|"),
  "gu",
);

const opaque = (raw: string, bounded = false): Placeholder => ({ raw, kind: "opaque", bounded });

function splitReferences(text: string): Piece[] {
  const pieces: Piece[] = [];
  let from = 0;
  for (const match of text.matchAll(REFERENCE)) {
    // "and/or" and "client/server" are words, not paths.
    if (/^\p{L}+\/\p{L}+$/u.test(match[0])) continue;
    if (match.index > from) pieces.push(text.slice(from, match.index));
    pieces.push(opaque(match[0], true));
    from = match.index + match[0].length;
  }
  if (from < text.length) pieces.push(text.slice(from));
  return pieces;
}

const offsets = (node: Nodes): readonly [number, number] | null => {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : [start, end];
};

/** The inline pieces between `from` and `to`, or null when a node has no position to cut at. */
function inlinePieces(
  source: string,
  children: ReadonlyArray<Nodes>,
  from: number,
  to: number,
  depth = 0,
): Piece[] | null {
  if (depth > MAX_INLINE_DEPTH) return null;
  const pieces: Piece[] = [];
  let cursor = from;
  for (const child of children) {
    const span = offsets(child);
    if (span === null || span[0] < cursor || span[1] > to) return null;
    // Between siblings sits only what continues a quote or list on the next line.
    if (span[0] > cursor) pieces.push(opaque(source.slice(cursor, span[0])));
    const raw = source.slice(span[0], span[1]);
    cursor = span[1];
    if (child.type === "text") {
      pieces.push(...splitReferences(raw));
      continue;
    }
    const inner = "children" in child ? (child.children as ReadonlyArray<Nodes>) : [];
    const first = inner[0] && offsets(inner[0]);
    const last = inner.length > 0 ? offsets(inner[inner.length - 1]!) : null;
    if (child.type === "emphasis" || child.type === "strong" || child.type === "delete") {
      if (!first || !last) return null;
      const nested = inlinePieces(source, inner, first[0], last[1], depth + 1);
      if (nested === null) return null;
      pieces.push(source.slice(span[0], first[0]), ...nested, source.slice(last[1], span[1]));
      continue;
    }
    if (child.type === "link" || child.type === "linkReference") {
      const written = first && last && first[0] > span[0] && raw.startsWith("[");
      if (!written) {
        pieces.push(opaque(raw, true));
        continue;
      }
      const label = inlinePieces(source, inner, first[0], last[1], depth + 1);
      if (label === null) return null;
      if (!label.some((piece) => typeof piece === "string" && /\p{L}/u.test(piece))) {
        pieces.push(opaque(raw));
        continue;
      }
      pieces.push(
        { raw: source.slice(span[0], first[0]), kind: "open", bounded: false },
        ...label,
        { raw: source.slice(last[1], span[1]), kind: "close", bounded: false },
      );
      continue;
    }
    pieces.push({ raw, kind: child.type === "html" ? "html" : "opaque", bounded: false });
  }
  return pieces;
}

/** Rows of badges or a chain of references become one placeholder, which is easier to keep. */
function joinPlaceholders(pieces: ReadonlyArray<Piece>): Piece[] {
  const joined: Piece[] = [];
  for (const piece of pieces) {
    if (piece === "") continue;
    const previous = joined.at(-1);
    const before = joined.at(-2);
    if (typeof piece === "string") {
      if (typeof previous === "string") joined[joined.length - 1] = previous + piece;
      else joined.push(piece);
    } else if (piece.kind !== "opaque") {
      joined.push(piece);
    } else if (typeof previous === "object" && previous.kind === "opaque") {
      joined[joined.length - 1] = opaque(
        previous.raw + piece.raw,
        previous.bounded || piece.bounded,
      );
    } else if (
      typeof previous === "string" &&
      /^\s+$/.test(previous) &&
      typeof before === "object" &&
      before.kind === "opaque"
    ) {
      joined.splice(
        -2,
        2,
        opaque(before.raw + previous + piece.raw, before.bounded || piece.bounded),
      );
    } else {
      joined.push(piece);
    }
  }
  return joined;
}

const LINE_BREAK = /[ \t]*\r?\n[ \t>]*/g;

function makeUnit(
  source: string,
  start: number,
  end: number,
  pieces: ReadonlyArray<Piece>,
  options: { readonly oneLine: boolean; readonly tableCell: boolean; readonly inlineOnly: boolean },
): Unit | null {
  const joined = joinPlaceholders(pieces);
  if (!joined.some((piece) => typeof piece === "string" && /\p{L}{2}/u.test(piece))) {
    // One ideograph can be a whole table cell; one Latin letter is a label.
    const bare = joined.filter((piece) => typeof piece === "string").join("");
    if (!/[\p{Script=Han}\p{Script=Hangul}]/u.test(bare)) return null;
  }
  const placeholders: Placeholder[] = [];
  const text = joined
    .map((piece) => {
      if (typeof piece === "string") return piece.replace(LINE_BREAK, "\n");
      placeholders.push(piece);
      return `⟦${placeholders.length}⟧`;
    })
    .join("");
  const wrap = /\n([ \t>]*)/.exec(source.slice(start, end));
  return {
    start,
    end,
    text,
    placeholders,
    continuation: options.oneLine ? null : (wrap?.[1] ?? null),
    tableCell: options.tableCell,
    inlineOnly: options.inlineOnly,
  };
}

const ALERT_MARKER = /^\[!\w+\][ \t]*(?:\r?\n[ \t>]*)?/;

function markdownUnits(source: string, tree: Root): Unit[] {
  const units: Unit[] = [];
  // A loop, not recursion: quotes and lists can nest deeper than the call stack.
  const pending: Nodes[] = [tree];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      const first = node.children[0] && offsets(node.children[0]);
      const last = node.children.length > 0 ? offsets(node.children.at(-1)!) : null;
      if (!first || !last) continue;
      const [start, end] = [first[0], last[1]];
      const pieces = inlinePieces(source, node.children, start, end);
      if (pieces === null) continue;
      // `> [!NOTE]` works only as the first thing on its own line.
      let marker = 0;
      if (node.type === "paragraph" && typeof pieces[0] === "string") {
        marker = ALERT_MARKER.exec(pieces[0])?.[0].length ?? 0;
        pieces[0] = pieces[0].slice(marker);
      }
      const nodeStart = node.position?.start.offset;
      const atxHeading =
        node.type === "heading" && nodeStart !== undefined && source[nodeStart] === "#";
      const unit = makeUnit(source, start + marker, end, pieces, {
        oneLine: node.type !== "paragraph",
        tableCell: node.type === "tableCell",
        inlineOnly: node.type === "tableCell" || atxHeading,
      });
      if (unit !== null) units.push(unit);
      continue;
    }
    if ("children" in node) pending.push(...([...node.children].reverse() as Nodes[]));
  }
  return units.sort((left, right) => left.start - right.start);
}

const textReferences = (value: string): string[] => {
  const found: string[] = [];
  for (const match of value.matchAll(MENTION_OR_REFERENCE)) found.push(match[0]);
  return found;
};

function inlineHeld(children: ReadonlyArray<Nodes>): string[] {
  const held: string[] = [];
  const pending: Nodes[] = [...children];
  for (let child = pending.pop(); child !== undefined; child = pending.pop()) {
    if (child.type === "text") {
      for (const ref of textReferences(child.value)) held.push(JSON.stringify(["ref", ref]));
      continue;
    }
    if (child.type === "emphasis" || child.type === "strong" || child.type === "delete") {
      pending.push(...(child.children as Nodes[]));
      continue;
    }
    if (child.type === "link" || child.type === "linkReference") {
      held.push(
        JSON.stringify([
          child.type,
          "url" in child ? child.url : null,
          null,
          "identifier" in child ? child.identifier : null,
          inlineHeld(child.children as Nodes[]),
        ]),
      );
      continue;
    }
    held.push(
      JSON.stringify([
        child.type,
        "url" in child ? child.url : null,
        "value" in child ? child.value : null,
        "identifier" in child ? child.identifier : null,
      ]),
    );
  }
  return held.sort();
}

/** What must survive, in order: blocks as they nest, and per block what its placeholders held. */
function structure(root: Nodes): string {
  const parts: string[] = [];
  const pending: Array<Nodes | string> = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (typeof node === "string") {
      parts.push(node);
      continue;
    }
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      parts.push(node.type, ...inlineHeld(node.children));
      continue;
    }
    parts.push(
      node.type,
      "value" in node ? node.value : "",
      "checked" in node ? String(node.checked) : "",
    );
    if ("children" in node) pending.push(")", ...([...node.children].reverse() as Nodes[]));
  }
  return JSON.stringify(parts);
}

const LETTER = /[\p{L}\p{N}_]/u;
// What would turn a line of prose into another kind of block.
const BLOCK_START = /^(?:(\d+)([.)])(?=\s|$)|([#>+*|=~`-]))/;

/** The answer with its placeholders filled in, as lines, or null when it cannot be trusted. */
function fillPlaceholders(unit: Unit, answer: string): string[] | null {
  if (answer.length > maxAnswerLength(unit.text)) return null;
  const parts = answer
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/⟦\s*(\d+)\s*⟧/);
  const seen = new Set<number>();
  let open = 0;
  let lastHtml = -1;
  let filled = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (index % 2 === 0) {
      if (/[⟦⟧]/.test(part)) return null;
      const previous = index > 0 ? unit.placeholders[Number(parts[index - 1]) - 1] : undefined;
      if (previous?.bounded && LETTER.test(part.charAt(0))) filled += " ";
      const prose = part.replace(/[ \t]*\n\s*/g, unit.continuation === null ? " " : "\n");
      filled += unit.tableCell ? prose.replace(/(?<!\\)\|/g, "\\|") : prose;
      continue;
    }
    const number = Number(part) - 1;
    const placeholder = unit.placeholders[number];
    if (placeholder === undefined || seen.has(number)) return null;
    seen.add(number);
    if (placeholder.kind === "open") {
      if (open !== 0) return null;
      open = number + 1;
    } else if (placeholder.kind === "close") {
      // A link closes with its own target, so two links cannot trade places.
      if (open === 0 || nextClose(unit.placeholders, open) !== number) return null;
      open = 0;
    } else if (placeholder.kind === "html") {
      if (number < lastHtml) return null;
      lastHtml = number;
    }
    if (placeholder.bounded && LETTER.test(filled.at(-1) ?? "")) filled += " ";
    filled += placeholder.raw;
  }
  return seen.size === unit.placeholders.length && open === 0 ? filled.split("\n") : null;
}

const nextClose = (placeholders: ReadonlyArray<Placeholder>, from: number) =>
  placeholders.findIndex((placeholder, index) => index >= from && placeholder.kind === "close");

function restoreMarkdown(source: string, unit: Unit, answer: string): string | null {
  const lines = fillPlaceholders(unit, answer);
  if (lines === null || lines.every((line) => line.trim() === "")) return null;
  const original = source.slice(unit.start, unit.end);
  const startsOpaque = /^⟦/.test(answer.trim());
  const safe = unit.inlineOnly
    ? lines
    : lines.map((line, index) =>
        // The source already opens this way (`**bold**`), or a placeholder put it there.
        (index === 0 && startsOpaque) || /^(?:\*\*|\*(?=\S)|~~|`)/.test(line)
          ? line
          : line.replace(BLOCK_START, (_all, digits, dot, mark) =>
              digits === undefined ? `\\${mark}` : `${digits}\\${dot}`,
            ),
      );
  const restored = safe.join(`\n${unit.continuation ?? ""}`);
  // Read alone, both must be one paragraph that holds the same code, links, images, and tags.
  const prefix = unit.inlineOnly ? "x " : "";
  const parsedSafe = parse(`${prefix}${safe.join("\n")}`);
  const parsedOriginal = parse(`${prefix}${original.replace(LINE_BREAK, "\n")}`);
  if (parsedSafe === null || parsedOriginal === null) return null;
  return structure(parsedSafe) === structure(parsedOriginal) ? restored : null;
}

const withoutSpace = (text: string) => text.replace(/\s/g, "");

/** Short text and names are left out: nothing tells their language, and keeping them can be right. */
const leftUntranslated = (text: string, answer: string, targetLanguage: string) =>
  withoutSpace(text) === withoutSpace(answer) &&
  detectProseLanguage(text) !== null &&
  matchProseLanguage(text, targetLanguage) === "other";

function planUnits(
  source: string,
  units: ReadonlyArray<Unit>,
  restore: (unit: Unit, answer: string) => string | null,
  check: (text: string) => boolean,
  targetLanguage: string | undefined,
): TranslationPlan {
  const restoreAnswer = (unit: Unit, answer: string | null) =>
    answer === null ||
    (targetLanguage !== undefined && leftUntranslated(unit.text, answer, targetLanguage))
      ? null
      : restore(unit, answer);
  return {
    units: units.map((unit) => unit.text),
    accepts: (index, answer) => restoreAnswer(units[index]!, answer) !== null,
    apply: (answers) => {
      let text = "";
      let cursor = 0;
      let restoredCount = 0;
      units.forEach((unit, index) => {
        const restored = restoreAnswer(unit, answers[index] ?? null);
        if (restored === null) return;
        restoredCount += 1;
        text += source.slice(cursor, unit.start) + restored;
        cursor = unit.end;
      });
      text += source.slice(cursor);
      return restoredCount === 0 || !check(text)
        ? null
        : { text, complete: restoredCount === units.length };
    },
  };
}

/** With `targetLanguage`, an answer that only repeats a piece in another language is refused too. */
export function planTranslation(
  source: string,
  format: TranslationFormat,
  targetLanguage?: string,
): TranslationPlan {
  if (format === "plain") {
    const unit = makeUnit(source, 0, source.length, splitReferences(source), {
      oneLine: true,
      tableCell: false,
      inlineOnly: false,
    });
    const expectedRefs = JSON.stringify(textReferences(source).sort());
    return planUnits(
      source,
      unit === null ? [] : [unit],
      (target, answer) => {
        const restored = fillPlaceholders(target, answer)?.join(" ").trim() || null;
        return restored !== null && JSON.stringify(textReferences(restored).sort()) === expectedRefs
          ? restored
          : null;
      },
      () => true,
      targetLanguage,
    );
  }
  const tree = parse(source);
  if (tree === null) {
    return { units: [], accepts: () => false, apply: () => null };
  }
  const before = structure(tree);
  return planUnits(
    source,
    markdownUnits(source, tree),
    (unit, answer) => restoreMarkdown(source, unit, answer),
    (text) => {
      const after = parse(text);
      return after !== null && structure(after) === before;
    },
    targetLanguage,
  );
}
