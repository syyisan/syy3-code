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
  readonly important: boolean;
}
/** Any value a rule gives one of the drawing properties; without an `id` it names no drawing. */
interface DrawingValue {
  readonly name: string;
  readonly id: string | undefined;
  readonly important: boolean;
}
const markers = ["marker-start", "marker-mid", "marker-end"];
/** What the functions that hide an address, or bring one in from elsewhere, are called. */
const indirect = /^(?:if|src|type|inherit|image|image-set|-webkit-image-set|--.*)$/;

interface Resolver {
  /** Replaces an address; `uses` bounds how many elements can draw it, and 0 allows no drawing. */
  readonly resolve: (url: string, uses: number) => Promise<string>;
  /** How many elements the document has. */
  readonly total: number;
}

async function declaration(
  authored: readonly Token[],
  options: Resolver & { readonly uses: number; readonly refer: (found: DrawingValue) => void },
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
    (indirect.test(token.value) || (token.value === "attr" && name !== "content"));
  if (value.some(isIndirect) || (custom && urls.length)) return removed;
  if (notInherited.test(name) && names.has("inherit")) return removed;
  const written = value.filter((token) => !isBlank(token));
  const important =
    written.at(-1)?.value.toLowerCase() === "important" && written.at(-2)?.raw === "!";
  const refer = (id?: string) => {
    if (drawingProperties.has(name))
      for (const part of name === "marker" ? markers : [name])
        options.refer({ name: part, id, important });
  };
  if (urls.some((token) => token.value.trim().startsWith("#"))) {
    const [first, ...rest] = written;
    if (urls.length > 1 || first?.type !== "url" || !drawingProperties.has(name)) return removed;
    refer(referenceId(first.value));
    if (name !== "fill" && name !== "stroke") return removed;
    // Without the drawing, a shape shows the color the book names after it, and never black.
    const color = important ? rest.slice(0, -2) : rest;
    const shown = color.length ? color.map((token) => token.raw).join("") : "none";
    return { name, css: `${name}:${shown}${important ? "!important" : ""}` };
  }
  refer();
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
  const important = new Set<string>();
  const kept: string[] = [];
  for (const item of parse(css)) {
    if (item.items) continue;
    const result = await declaration(item.tokens, {
      ...resolver,
      uses: 1,
      refer: ({ id, ...found }) => {
        if (id !== undefined) references.push({ ...found, id });
        if (found.important) important.add(found.name);
      },
    });
    if (!result) continue;
    names.add(result.name);
    if (result.css !== undefined) kept.push(result.css);
  }
  return { css: kept.join(";"), references, names, important };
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
      (token.type === "function" && (token.value === "attr" || indirect.test(token.value))) ||
      (token.type === "ident" &&
        (/^context-/i.test(token.value) ||
          (notInherited.test(name) && token.value.toLowerCase() === "inherit"))),
  );
  return unsafe ? {} : { text: value };
}

interface Compound {
  /** How it relates to the part before it. */
  readonly combinator: " " | ">" | "+" | "~";
  readonly tag: string;
  readonly id: string;
  readonly classes: readonly string[];
}
interface Selector {
  /** The class, ID or tag that every match has. */
  readonly key: string;
  /** Its parts from the last to the first, or nothing when it asks for more than names. */
  readonly parts: readonly Compound[] | undefined;
  readonly specificity: number;
}

function selectors(prelude: readonly Token[]): Selector[] {
  const list: Token[][] = [[]];
  let depth = 0;
  for (const token of prelude) {
    if (token.type === "function" || token.raw === "(" || token.raw === "[") depth++;
    if (!depth && token.raw === ",") list.push([]);
    else if (token.type !== "comment")
      list.at(-1)!.push(depth ? { type: "bad", raw: "", value: "" } : token);
    if (token.raw === ")" || token.raw === "]") depth--;
  }
  return list.map((authored) => {
    const parts: (Compound & { classes: string[] })[] = [];
    let known = true;
    let unclear = false;
    let next: Compound["combinator"] | undefined = " ";
    let last = { combinator: " " as Compound["combinator"], tag: "", id: "", classes: [""] };
    let specificity = 0;
    for (let i = 0; i < authored.length; i++) {
      const token = authored[i]!;
      const combinator = token.type === "space" ? " " : /^[>+~]$/.test(token.raw) && token.raw;
      if (combinator) {
        // A selector cannot start with one, and spaces around another one mean nothing.
        if (combinator !== " " && (!parts.length || (next && next !== " "))) known = false;
        if (!next || next === " ") next = combinator as Compound["combinator"];
        continue;
      }
      if (next) {
        last = { combinator: next, tag: "", id: "", classes: [] };
        parts.push(last);
        next = undefined;
        unclear = false;
        if (token.type === "ident") {
          last.tag = token.value.toLowerCase();
          specificity += 1;
          continue;
        }
        if (token.raw === "*") continue;
      }
      const name = authored[i + 1];
      if (token.raw === "." && name?.type === "ident") {
        last.classes.push(name.value);
        specificity += 1_000;
        i++;
      } else if (token.type === "hash" && !last.id) {
        last.id = token.value;
        specificity += 1_000_000;
      } else {
        known = false;
        if (token.raw === "&" || token.raw === "|") unclear = true;
      }
    }
    if (next && next !== " ") known = false;
    const [className] = last.classes;
    const mark = last.id ? `#${last.id}` : className ? `.${className}` : last.tag;
    return {
      key: unclear ? "" : mark,
      parts: known && parts.length ? parts.toReversed() : undefined,
      specificity,
    };
  });
}

/** An element as selectors see it. */
export interface StyledElement {
  readonly tags: readonly string[];
  readonly classes: readonly string[];
  readonly id: string | undefined;
  readonly parent: StyledElement | undefined;
  /** The element before it with the same parent. */
  readonly previous: StyledElement | undefined;
}
interface DrawingRule extends DrawingValue {
  readonly parts: readonly Compound[];
  /** Greater wins, from the first number on. */
  readonly rank: readonly number[];
}
const MAX_MATCH_STEPS = 5_000_000;
function compareRanks(a: readonly number[], b: readonly number[]) {
  const i = a.findIndex((rank, at) => rank !== b[at]);
  return i < 0 ? 0 : a[i]! - b[i]!;
}

/** What selectors can match in one document, and the drawings its rules give to elements. */
export class StyleIndex {
  readonly #counts = new Map<string, number>();
  readonly #rules = new Map<string, DrawingRule[]>();
  #order = 0;
  #steps = 0;
  total = 0;

  add(element: StyledElement) {
    this.total++;
    for (const key of this.#keys(element)) this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
  }
  #keys({ tags, classes, id }: StyledElement) {
    return new Set([...tags, ...classes.map((name) => `.${name}`), ...(id ? [`#${id}`] : [])]);
  }
  count(key: string) {
    return key ? (this.#counts.get(key) ?? 0) : this.total;
  }
  refer({ key, parts, specificity }: Selector, layered: boolean, value: DrawingValue) {
    if (!parts) return;
    const { important } = value;
    const rules = this.#rules.get(key) ?? [];
    // Layers give way to other rules, except among important ones.
    const rank = [Number(important), Number(layered === important), specificity, this.#order++];
    rules.push({ ...value, parts, rank });
    this.#rules.set(key, rules);
  }
  #matches(element: StyledElement, parts: readonly Compound[], at = 0): boolean {
    if (this.#steps++ > MAX_MATCH_STEPS) return false;
    const { tag, id, classes, combinator } = parts[at]!;
    if (
      (tag && !element.tags.includes(tag)) ||
      (id && element.id !== id) ||
      !classes.every((name) => element.classes.includes(name))
    )
      return false;
    if (at + 1 === parts.length) return true;
    const direction = combinator === " " || combinator === ">" ? "parent" : "previous";
    for (let other = element[direction]; other; other = other[direction]) {
      if (this.#matches(other, parts, at + 1)) return true;
      if (combinator === ">" || combinator === "+") return false;
    }
    return false;
  }
  /** The drawings the winning rules name. A winning rule that names none leaves the CSS to say so. */
  references(element: StyledElement): DrawingReference[] {
    if (!this.#rules.size) return [];
    const winners = new Map<string, DrawingRule>();
    for (const key of ["", ...this.#keys(element)])
      for (const rule of this.#rules.get(key) ?? []) {
        if (this.#steps++ > MAX_MATCH_STEPS) return [];
        const winner = winners.get(rule.name);
        const outranked = winner && !(compareRanks(rule.rank, winner.rank) > 0);
        if (!outranked && this.#matches(element, rule.parts)) winners.set(rule.name, rule);
      }
    return [...winners.values()].flatMap(({ name, id, important }) =>
      id === undefined ? [] : [{ name, id, important }],
    );
  }
}

/** Whether a media query holds for every screen. */
export const coversScreen = (media: string | undefined) =>
  !media || /^\s*(?:(?:only\s+)?screen|all)?\s*$/i.test(media);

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
    targets: readonly Selector[],
    applies: boolean,
    insideRule: boolean,
    layered: boolean,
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
        const layer = first.value === "layer";
        const query = item.tokens.slice(item.tokens.indexOf(first) + 1);
        const keeps = layer || (first.value === "media" && coversScreen(print(query)));
        const drawn = first.value !== "font-face" && first.value !== "counter-style";
        const block = await write(
          item.items,
          drawn ? index.total : 0,
          keeps ? targets : [],
          applies && keeps,
          insideRule,
          layered || layer,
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
          applies && !insideRule ? parts : [],
          applies,
          true,
          layered,
        );
        append(`${prelude.join("")}{${block}}`);
      } else {
        const kept = await declaration(item.tokens, {
          resolve,
          total: uses ? index.total : 0,
          uses,
          refer: (found) => {
            for (const target of targets) index.refer(target, layered, found);
          },
        });
        if (kept?.css !== undefined) append(kept.css, true);
      }
    }
    return result;
  }
  return write(parse(css), 0, [], options.applies, false, false);
}
