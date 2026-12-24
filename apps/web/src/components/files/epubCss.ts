/**
 * Reads a book's CSS the way CSS Syntax defines it and writes it again, so a browser cannot find
 * another meaning in it. References to drawings inside the document (`url(#…)`) never stay in the
 * CSS: the elements that carry them get them one by one, where `epubMarkup` can count them.
 */
import { referenceId, safeId } from "./epubIds";

type TokenType =
  | "space"
  | "comment"
  | "ident"
  | "function"
  | "at"
  | "hash"
  | "string"
  | "url"
  | "number"
  | "bad"
  | "delim";
interface Token {
  readonly type: TokenType;
  readonly raw: string;
  /** The name or address without escapes. */
  readonly value: string;
}
type Item =
  | { readonly tokens: Token[]; readonly items?: undefined }
  | { readonly tokens: Token[]; readonly items: Item[] };

const MAX_NESTING = 32;

export function cssUnescape(value: string) {
  return value.replace(
    /\\(?:([\da-f]{1,6})(?:\r\n|[ \t\r\n\f])?|\r\n|[\r\n\f]|([\s\S]))/gi,
    (_, hex: string | undefined, char: string | undefined) => {
      if (!hex) return char ?? "";
      const code = Number.parseInt(hex, 16);
      const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return String.fromCodePoint(valid ? code : 0xfffd);
    },
  );
}

function tokenize(authored: string): Token[] {
  const css = authored.replace(/\r\n?|\f/g, "\n").replaceAll("\0", "\ufffd");
  const tokens: Token[] = [];
  let at = 0;
  const isName = (i: number) => {
    const code = css.charCodeAt(i);
    return (
      (code >= 97 && code <= 122) ||
      (code >= 65 && code <= 90) ||
      (code >= 48 && code <= 57) ||
      code === 45 ||
      code === 95 ||
      code >= 128
    );
  };
  const isDigit = (i: number) => css.charCodeAt(i) >= 48 && css.charCodeAt(i) <= 57;
  const isSpace = (i: number) => css[i] === " " || css[i] === "\n" || css[i] === "\t";
  const isEscape = (i: number) => css[i] === "\\" && i + 1 < css.length && css[i + 1] !== "\n";
  const isNameStart = (i: number) => isName(i) && !isDigit(i) && css[i] !== "-";
  const startsIdent = (i: number): boolean =>
    css[i] === "-"
      ? css[i + 1] === "-" || isNameStart(i + 1) || isEscape(i + 1)
      : isNameStart(i) || isEscape(i);
  const startsNumber = (i: number) => {
    const from = css[i] === "+" || css[i] === "-" ? i + 1 : i;
    return isDigit(from) || (css[from] === "." && isDigit(from + 1));
  };
  function escapeEnd(i: number) {
    let end = i + 1;
    while (end < i + 7 && /[\da-f]/i.test(css[end] ?? "")) end++;
    if (end === i + 1) return end + (css.codePointAt(end)! > 0xffff ? 2 : 1);
    return isSpace(end) ? end + 1 : end;
  }
  function nameEnd(i: number) {
    while (isName(i) || isEscape(i)) i = isEscape(i) ? escapeEnd(i) : i + 1;
    return i;
  }
  const skipSpace = (i: number) => {
    while (isSpace(i)) i++;
    return i;
  };
  const push = (type: TokenType, end: number, value = "", raw = css.slice(at, end)) => {
    tokens.push({ type, raw, value });
    at = end;
  };
  function stringEnd(i: number): { end: number; value: string } | undefined {
    const quote = css[i]!;
    let end = i + 1;
    while (end < css.length && css[end] !== quote) {
      if (css[end] === "\n") return;
      end += css[end] === "\\" ? 2 : 1;
    }
    end = Math.min(end, css.length);
    return { end: Math.min(end + 1, css.length), value: cssUnescape(css.slice(i + 1, end)) };
  }
  function url(open: number) {
    let end = skipSpace(open);
    let value: string | undefined;
    if (css[end] === '"' || css[end] === "'") {
      const string = stringEnd(end);
      if (string) {
        value = string.value;
        end = skipSpace(string.end);
      }
    } else {
      const start = end;
      while (
        isEscape(end) ||
        (end < css.length && !isSpace(end) && !/["'()\\\0-\x08\x0b\x0e-\x1f\x7f]/.test(css[end]!))
      )
        end = isEscape(end) ? escapeEnd(end) : end + 1;
      value = cssUnescape(css.slice(start, end));
      end = skipSpace(end);
    }
    if (value !== undefined && (end >= css.length || css[end] === ")"))
      return end < css.length
        ? push("url", end + 1, value)
        : push("url", end, value, `url(${quoted(value)})`);
    while (end < css.length && css[end] !== ")") end = isEscape(end) ? escapeEnd(end) : end + 1;
    push("bad", Math.min(end + 1, css.length));
  }
  while (at < css.length) {
    const char = css[at]!;
    if (isSpace(at)) push("space", skipSpace(at));
    else if (css.startsWith("/*", at)) {
      const end = css.indexOf("*/", at + 2);
      if (end < 0) push("space", css.length, "", " ");
      else push("comment", end + 2);
    } else if (css.startsWith("<!--", at)) push("space", at + 4, "", " ");
    else if (css.startsWith("-->", at)) push("space", at + 3, "", " ");
    else if (char === '"' || char === "'") {
      const string = stringEnd(at);
      if (string) {
        // Written again rather than copied: it may lack its closing quote.
        const closed = css[string.end - 1] === char && string.end - 1 > at;
        if (closed && string.end < css.length) push("string", string.end, string.value);
        else push("string", string.end, string.value, quoted(string.value));
      } else {
        const end = css.indexOf("\n", at);
        push("bad", end);
      }
    } else if (char === "#" && (isName(at + 1) || isEscape(at + 1))) {
      const end = nameEnd(at + 1);
      push("hash", end, cssUnescape(css.slice(at + 1, end)));
    } else if (startsNumber(at)) {
      const number = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?/iy;
      number.lastIndex = at;
      const end = at + number.exec(css)![0].length;
      push("number", startsIdent(end) ? nameEnd(end) : css[end] === "%" ? end + 1 : end);
    } else if (char === "@" && startsIdent(at + 1)) {
      const end = nameEnd(at + 1);
      push("at", end, cssUnescape(css.slice(at + 1, end)).toLowerCase());
    } else if (startsIdent(at)) {
      const end = nameEnd(at);
      const value = cssUnescape(css.slice(at, end));
      if (css[end] !== "(") push("ident", end, value);
      else if (value.toLowerCase() === "url") url(end + 1);
      else push("function", end + 1, value.toLowerCase());
    } else if (char === "\\") push("bad", at + 1);
    else push("delim", at + 1, char);
  }
  return tokens;
}

// A raw control character can end a string or change on parsing.
const quoted = (value: string) =>
  `"${value.replace(/["\\\0-\x1f\x7f]/g, (char) =>
    char < " " || char === "\x7f" ? `\\${char.charCodeAt(0).toString(16)} ` : `\\${char}`,
  )}"`;

const closers: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function parse(css: string): Item[] {
  const tokens = tokenize(css);
  let at = 0;
  function items(depth: number): Item[] {
    const result: Item[] = [];
    let current: Token[] = [];
    let broken = false;
    const expected: string[] = [];
    const finish = () => {
      while (expected.length) {
        const raw = expected.pop()!;
        current.push({ type: "delim", raw, value: raw });
      }
      if (!broken && current.some((token) => token.type !== "space"))
        result.push({ tokens: current });
      current = [];
      broken = false;
    };
    while (at < tokens.length) {
      const token = tokens[at++]!;
      const value = token.type === "delim" ? token.value : token.type === "function" ? "(" : "";
      if (token.type === "bad") broken = true;
      else if (expected.length) {
        // A block inside brackets has no use in a book and would need its own rules.
        if (value === "{") broken = true;
        current.push(token);
        if (closers[value]) expected.push(closers[value]);
        else if (value === expected.at(-1)) expected.pop();
        else if (/^[)\]}]$/.test(value)) broken = true;
      } else if (value === ";") finish();
      else if (value === "{") {
        const nested = items(depth + 1);
        if (!broken && depth < MAX_NESTING) result.push({ tokens: current, items: nested });
        current = [];
        broken = false;
      } else if (value === "}") {
        if (depth) break;
        broken = true;
      } else {
        current.push(token);
        if (closers[value]) expected.push(closers[value]);
        else if (value === ")" || value === "]") broken = true;
      }
    }
    finish();
    return result;
  }
  return items(0);
}

const drawingProperties = new Set([
  "clip-path",
  "mask",
  "filter",
  "fill",
  "stroke",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
]);
export const isDrawingProperty = (name: string) => drawingProperties.has(name);
// These reach only the elements a rule selects, unless a value is inherited explicitly.
const notInherited =
  /^(?:clip-path|mask(?:-.+)?|filter|backdrop-filter|background(?:-.+)?|border-image(?:-.+)?|content|all)$/;
const knownAtRules = new Set([
  "media",
  "supports",
  "layer",
  "container",
  "font-face",
  "font-feature-values",
  "counter-style",
  "namespace",
  "page",
]);
const isBlank = (token: Token) => token.type === "space" || token.type === "comment";
const print = (tokens: readonly Token[]) => tokens.map((token) => token.raw).join("");

export interface DrawingReference {
  readonly name: string;
  readonly id: string;
}

interface Resolver {
  /** Replaces an address; `uses` bounds how many elements can draw it, and 0 allows no drawing. */
  readonly resolve: (url: string, uses: number) => Promise<string>;
  /** How many elements the document has. */
  readonly total: number;
}

async function declaration(
  authored: readonly Token[],
  options: Resolver & { readonly uses: number; readonly refer: (found: DrawingReference) => void },
): Promise<{ readonly name: string; readonly css: string | undefined } | undefined> {
  const start = authored.findIndex((token) => !isBlank(token));
  const property = authored[start];
  if (property?.type !== "ident") return;
  const colon = authored.findIndex((token, i) => i > start && !isBlank(token));
  if (authored[colon]?.raw !== ":") return;
  const custom = property.value.startsWith("--");
  const name = custom
    ? property.value
    : property.value.toLowerCase().replace(/^-(?:webkit|moz|ms|o)-/, "");
  const value = authored.slice(colon + 1);
  const names = new Set(
    value.filter((token) => token.type === "ident").map((token) => token.value.toLowerCase()),
  );
  const urls = value.filter((token) => token.type === "url");
  const removed = { name, css: undefined };
  // A shape can only come from its attributes, whose size is counted.
  if (name === "d") return removed;
  if (names.has("context-fill") || names.has("context-stroke")) return removed;
  // Substituted text could bring back what is removed here.
  const isIndirect = (token: Token) =>
    token.type === "function" &&
    (token.value.startsWith("--") ||
      /^(?:if|src|type|inherit)$/.test(token.value) ||
      (token.value === "attr" && name !== "content"));
  if (value.some(isIndirect) || (custom && urls.length)) return removed;
  if (notInherited.test(name) && names.has("inherit")) return removed;
  if (urls.some((token) => token.value.trim().startsWith("#"))) {
    const [first] = value.filter((token) => !isBlank(token));
    if (urls.length === 1 && first?.type === "url" && drawingProperties.has(name)) {
      const id = referenceId(first.value);
      const parts = name === "marker" ? ["marker-start", "marker-mid", "marker-end"] : [name];
      for (const part of parts) options.refer({ name: part, id });
    }
    return removed;
  }
  let css = print(authored.slice(0, colon + 1));
  for (const token of value)
    if (token.type === "url") {
      const url = await options.resolve(
        token.value,
        // SVG elements take masks too, and `use` could copy those out of sight.
        name.startsWith("mask") ? 0 : notInherited.test(name) ? options.uses : options.total,
      );
      css += url ? `url(${quoted(url)})` : "url(about:blank)";
    } else css += token.raw;
  return { name, css };
}

/** The declarations of a `style` attribute, and the drawings they refer to. */
export async function rewriteDeclarations(css: string, resolver: Resolver) {
  const references: DrawingReference[] = [];
  const names = new Set<string>();
  const kept: string[] = [];
  for (const item of parse(css)) {
    if (item.items) continue;
    const result = await declaration(item.tokens, {
      ...resolver,
      uses: 1,
      refer: (found) => references.push(found),
    });
    if (!result) continue;
    names.add(result.name);
    if (result.css !== undefined) kept.push(result.css);
  }
  return { css: kept.join(";"), references, names };
}

/** The drawing a presentation attribute refers to, or the text it may keep. */
export function readPresentation(name: string, value: string) {
  const tokens = tokenize(value).filter((token) => !isBlank(token));
  const url = tokens.find((token) => token.type === "url");
  if (url) {
    const local = tokens[0] === url && url.value.trim().startsWith("#");
    return { id: local && drawingProperties.has(name) ? referenceId(url.value) : undefined };
  }
  const unsafe = tokens.some(
    (token) =>
      token.type === "bad" ||
      (token.type === "function" && /^(?:if|src|attr|inherit|--.*)$/.test(token.value)) ||
      (token.type === "ident" &&
        (/^context-/i.test(token.value) ||
          (notInherited.test(name) && token.value.toLowerCase() === "inherit"))),
  );
  return unsafe ? {} : { text: value };
}

/** Splits a selector list, and names the class, ID or tag that every match of each part must have. */
function selectors(prelude: readonly Token[]) {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of prelude) {
    if (token.type === "function" || token.raw === "(" || token.raw === "[") depth++;
    if (!depth && token.raw === ",") parts.push([]);
    else if (token.type !== "comment")
      parts.at(-1)!.push(depth ? { type: "bad", raw: "", value: "" } : token);
    if (token.raw === ")" || token.raw === "]") depth--;
  }
  return parts.map((part) => {
    while (part[0]?.type === "space") part.shift();
    while (part.at(-1)?.type === "space") part.pop();
    const combinator = part.findLastIndex(
      (token) => token.type === "space" || /^[>+~]$/.test(token.raw),
    );
    const compound = part.slice(combinator + 1);
    let tag = "";
    let mark = "";
    let simple = combinator < 0;
    for (const [i, token] of compound.entries()) {
      const before = compound[i - 1]?.raw;
      if (token.type === "ident" && i === 0) tag = token.value.toLowerCase();
      else if (token.type === "ident" && before === ".") {
        if (mark) simple = false;
        else mark = `.${token.value}`;
      } else if (token.type === "hash") {
        if (mark) simple = false;
        else mark = `#${token.value}`;
      } else if (token.raw !== "." && !(token.raw === "*" && i === 0)) simple = false;
    }
    const unclear = compound.some((token) => token.raw === "&" || token.raw === "|");
    return { key: unclear ? "" : mark || tag, simple: simple && !unclear, exact: tag + mark };
  });
}

/** What selectors can match in one document, and the drawings its rules give to elements. */
export class StyleIndex {
  readonly #counts = new Map<string, number>();
  readonly #references = new Map<string, Map<string, { id: string; order: number }>>();
  #order = 0;
  total = 0;

  add(tags: readonly string[], classes: readonly string[], id: string | undefined) {
    this.total++;
    const keys = [...tags, ...classes.map((name) => `.${name}`), ...(id ? [`#${id}`] : [])];
    for (const key of new Set(keys)) this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
  }
  count(key: string) {
    return key ? (this.#counts.get(key) ?? 0) : this.total;
  }
  refer(selector: string, { name, id }: DrawingReference) {
    const found = this.#references.get(selector) ?? new Map();
    found.set(name, { id, order: this.#order++ });
    this.#references.set(selector, found);
  }
  references(tag: string, classes: readonly string[], id: string | undefined) {
    const found = new Map<string, { id: string; order: number }>();
    if (!this.#references.size) return found;
    for (const mark of ["", ...classes.map((name) => `.${name}`), ...(id ? [`#${id}`] : [])])
      for (const key of mark ? [mark, tag + mark] : ["", tag])
        for (const [name, reference] of this.#references.get(key) ?? [])
          if ((found.get(name)?.order ?? -1) < reference.order) found.set(name, reference);
    return found;
  }
}

export async function rewriteCss(
  css: string,
  options: {
    readonly index: StyleIndex;
    readonly resolve: Resolver["resolve"];
    /** Whether the whole sheet applies on a screen, so its drawings can go to the elements. */
    readonly applies: boolean;
  },
): Promise<string> {
  const { index, resolve } = options;
  async function write(
    items: readonly Item[],
    uses: number,
    targets: readonly string[],
    applies: boolean,
    insideRule: boolean,
  ): Promise<string> {
    let result = "";
    let open = false;
    const append = (text: string, declares = false) => {
      result += (open ? ";" : "") + text;
      open = declares;
    };
    for (const item of items) {
      const first = item.tokens.find((token) => !isBlank(token));
      if (first?.type === "at") {
        if (!knownAtRules.has(first.value)) continue;
        if (!item.items) {
          if (first.value === "layer" || first.value === "namespace")
            append(`${print(item.tokens)};`);
          continue;
        }
        if (item.tokens.some((token) => token.type === "url")) continue;
        const keeps = first.value === "layer";
        const drawn = first.value !== "font-face" && first.value !== "counter-style";
        const block = await write(
          item.items,
          drawn ? index.total : 0,
          keeps ? targets : [],
          applies && keeps,
          insideRule,
        );
        append(`${print(item.tokens)}{${block}}`);
      } else if (item.items) {
        if (first?.value.startsWith("--")) continue;
        if (item.tokens.some((token) => token.type === "url")) continue;
        const parts = selectors(item.tokens);
        const prelude = item.tokens.map((token) =>
          token.type === "hash" ? `#${safeId(token.value)}` : token.raw,
        );
        const matches = insideRule
          ? index.total
          : Math.min(
              index.total,
              parts.reduce((sum, part) => sum + index.count(part.key), 0),
            );
        const block = await write(
          item.items,
          matches,
          applies && !insideRule ? parts.flatMap((part) => (part.simple ? [part.exact] : [])) : [],
          applies,
          true,
        );
        append(`${prelude.join("")}{${block}}`);
      } else {
        const kept = await declaration(item.tokens, {
          resolve,
          total: uses ? index.total : 0,
          uses,
          refer: (found) => {
            for (const target of targets) index.refer(target, found);
          },
        });
        if (kept?.css !== undefined) append(kept.css, true);
      }
    }
    return result;
  }
  return write(parse(css), 0, [], options.applies, false);
}
