import type { XmlNode } from "./documentPreviewXml";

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

const letter = (plain: string, hex: string) =>
  `(?:\\\\?${plain}|\\\\0{0,4}(?:${hex})(?:\\r\\n|[ \\t\\r\\n\\f])?)`;
const escapedUrl = new RegExp(
  `${letter("u", "55|75")}${letter("r", "52|72")}${letter("l", "4c|6c")}\\(`,
  "gi",
);
/** CSS may spell `url(` with escapes, which would hide an address from every later check. */
export const plainUrlNames = (css: string) =>
  css.includes("\\") ? css.replace(escapedUrl, "url(") : css;

// How far a reference reaches from the element that carries it: that element, everything that
// inherits a paint from it, or also every vertex of what inherits a marker from it.
type Spread = "element" | "paint" | "vertex";
type Reference = { readonly url: string; readonly spread: Spread };

const notInherited =
  /^(?:clip-path|(?:-webkit-)?mask(?:-[a-z-]+)?|filter|(?:-webkit-)?backdrop-filter|background(?:-image)?|(?:-webkit-)?border-image(?:-source)?|content)$/;
const inheritable = /clip-path|mask|filter|background|border-image|content|\ball\b/i;
const comments = /\/\*[\s\S]*?(?:\*\/|$)/g;

const spreadOf = (property: string): Spread =>
  notInherited.test(property)
    ? "element"
    : property === "fill" || property === "stroke"
      ? "paint"
      : "vertex";

/** The class, ID or tag that every element a selector matches must have; "" when it is not plain. */
function selectorKeys(prelude: string) {
  const plain = prelude.replace(comments, "");
  if (/[\\"'()&@|[]/.test(plain)) return [""];
  return plain.split(",").map((selector) => {
    const last = selector
      .split(/[ \t\n\r\f>+~]+/)
      .filter(Boolean)
      .at(-1);
    const compound = last?.split(":", 1)[0] ?? "";
    const match =
      /^(\*|[\w\u0080-\uffff-]+)?((?:[.#][\w\u0080-\uffff-]+)*)$/.exec(compound) ?? undefined;
    const names = match?.[2]?.match(/[.#][^.#]+/g) ?? [];
    const tag = match?.[1] === "*" ? "" : (match?.[1]?.toLowerCase() ?? "");
    return names.find((name) => name.startsWith(".")) ?? names[0] ?? tag;
  });
}

function styleReferences(css: string) {
  const found: (Reference & { keys: readonly string[] })[] = [];
  const preludes: string[] = [];
  const closers: string[] = [];
  let start = 0;
  // A brace inside other brackets means this scan and the browser may disagree about the rules.
  let unclear = false;
  for (const token of css.matchAll(
    /\/\*[\s\S]*?(?:\*\/|$)|\burl\(\s*(?:"([^"\\\n\r\f]*(?:\\[\s\S][^"\\\n\r\f]*)*)"|'([^'\\\n\r\f]*(?:\\[\s\S][^'\\\n\r\f]*)*)'|([^\s"'()\\]*(?:\\[\s\S][^\s"'()\\]*)*))\s*\)|"[^"\\\n\r\f]*(?:\\[\s\S][^"\\\n\r\f]*)*"?|'[^'\\\n\r\f]*(?:\\[\s\S][^'\\\n\r\f]*)*'?|\\[\s\S]|[{}()[\];]/gi,
  )) {
    const value = token[0];
    const url = token[1] ?? token[2] ?? token[3];
    if (url !== undefined) {
      const property = css.slice(start, token.index).replace(comments, "").split(":", 1)[0]!;
      found.push({
        url: cssUnescape(url).trim(),
        spread: spreadOf(property.trim().toLowerCase()),
        keys: selectorKeys(preludes.at(-1) ?? ""),
      });
    } else if (value === "(" || value === "[") {
      if (/url$/i.test(css.slice(Math.max(0, token.index - 3), token.index))) unclear = true;
      closers.push(value === "(" ? ")" : "]");
    } else if (value === ")" || value === "]") {
      if (closers.at(-1) === value) closers.pop();
    } else if (value === "{" || value === "}") {
      if (closers.length) unclear = true;
      if (value === "{") preludes.push(css.slice(start, token.index));
      else preludes.pop();
      start = token.index + 1;
    } else if (value === ";") start = token.index + 1;
  }
  return unclear ? found.map((reference) => ({ ...reference, keys: [""] })) : found;
}

const inheritsReferences = (css: string) =>
  cssUnescape(css.replace(comments, ""))
    .split(/[;{}]/)
    .some((declaration) => /inherit/i.test(declaration) && inheritable.test(declaration));

/** The IDs a browser may look for behind `#…`, or undefined when its spelling is malformed. */
export function fragmentIds(href: string) {
  const authored = href.slice(1);
  const cleaned = authored
    .replace(/[\t\n\r]/g, "")
    // URL parsing removes trailing control characters.
    .replace(/[\0-\x20]+$/, "");
  try {
    return new Set([authored, cleaned, decodeURIComponent(cleaned)]);
  } catch {
    return undefined;
  }
}

/** Every number and command counts, so a path never has more vertices than this. */
function pathParts(path: string) {
  let count = 0;
  let inNumber = false;
  let fraction = false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    const digit = code >= 48 && code <= 57;
    if (digit || code === 46) {
      if (!inNumber || (code === 46 && fraction)) {
        count++;
        fraction = false;
      }
      if (code === 46) fraction = true;
      inNumber = true;
    } else {
      inNumber = false;
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) count++;
    }
  }
  return count;
}

const localName = (node: XmlNode) => node.name.slice(node.name.lastIndexOf(":") + 1);
// These draw their children again for each element that refers to them.
const drawnResources = new Set(["marker", "mask", "pattern", "clipPath"]);
const plainResources = new Set(["filter", "linearGradient", "radialGradient"]);
// Elements the sanitizer or the HTML parser can make from an authored one.
const derivedTags: Record<string, readonly string[]> = {
  object: ["img"],
  form: ["div"],
  tr: ["tbody"],
  col: ["colgroup"],
  mfenced: ["mrow", "mo"],
};

const ownWeight = (node: XmlNode) =>
  node.name === "#text"
    ? Math.floor(node.text.length / 16)
    : 1 + Math.floor(((node.attrs.d?.length ?? 0) + (node.attrs.points?.length ?? 0)) / 64);

type Weight = { readonly count: number; readonly points: number; readonly cost: number };
const unbounded: Weight = { count: Infinity, points: Infinity, cost: Infinity };
const times = (count: number, cost: number) => (cost === 0 ? 0 : count * cost);

/**
 * Bounds how many elements a browser draws for a document: a few nested `use`, marker, mask or
 * pattern references can ask for billions. `own` is what the document itself holds, so the
 * difference is what its references add. It may count too much but never too little: an ID that
 * several elements share counts as the largest, because omitted markup can change which is first.
 */
export function epubCost(input: {
  readonly root: XmlNode;
  readonly styles: readonly string[];
  /** False when references inside the document are left out of the markup. */
  readonly copies: boolean;
  readonly image: (node: XmlNode) => number;
  readonly url: (url: string) => number;
}): { own: number; cost: number } {
  const ids = new Map<string, XmlNode[]>();
  let own = 0;
  const pending = [input.root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    own += ownWeight(node);
    const id = node.attrs.id;
    if (id !== undefined) {
      const same = ids.get(id);
      if (same) same.push(node);
      else ids.set(id, [node]);
    }
    for (const child of node.children) pending.push(child);
  }

  const rules = new Map<string, Reference[]>();
  let inherited = false;
  let stylePoints = 0;
  for (const css of input.styles) {
    if (inheritsReferences(css)) inherited = true;
    if (/path\(/i.test(css)) stylePoints += pathParts(css);
    for (const { keys, ...reference } of styleReferences(css))
      for (const key of keys) {
        const list = rules.get(key);
        if (list) list.push(reference);
        else rules.set(key, [reference]);
      }
  }

  function references(node: XmlNode): Reference[] {
    const found: Reference[] = [];
    for (const key in node.attrs) {
      const value = node.attrs[key]!;
      if (
        /inherit|\\/i.test(value) &&
        inheritsReferences(key === "style" ? value : `${key}:${value}`)
      )
        inherited = true;
      if (!/url\(|\\/i.test(value)) continue;
      const css = plainUrlNames(value);
      found.push(...styleReferences(key === "style" ? css : `${key}:${css}`));
    }
    return found;
  }
  const authored = new Map<XmlNode, Reference[]>();
  const walk = [input.root];
  for (let node = walk.pop(); node; node = walk.pop()) {
    const found = references(node);
    if (found.length) authored.set(node, found);
    for (const child of node.children) walk.push(child);
  }

  const weights = new Map<XmlNode, Weight>();
  let lookups = 0;
  const named = new Map<string, Weight>();
  function byName(href: string, depth: number): Weight {
    const known = named.get(href);
    if (known) return known;
    const names = fragmentIds(href);
    if (!names) return unbounded;
    let largest: Weight = { count: 0, points: 0, cost: 0 };
    for (const name of names)
      for (const node of ids.get(name) ?? []) {
        const weight = visit(node, depth + 1);
        largest = {
          count: Math.max(largest.count, weight.count),
          points: Math.max(largest.points, weight.points),
          cost: Math.max(largest.cost, weight.cost),
        };
      }
    named.set(href, largest);
    return largest;
  }
  const targets = new Map<string, number>();
  function target(url: string, depth: number) {
    const known = targets.get(url);
    if (known !== undefined) return known;
    const cost = targetCost(url, depth);
    targets.set(url, cost);
    return cost;
  }
  function targetCost(url: string, depth: number) {
    if (!url.startsWith("#")) return input.url(url);
    if (!input.copies) return 0;
    const names = fragmentIds(url);
    if (!names) return Infinity;
    let cost = 0;
    for (const name of names)
      for (const node of ids.get(name) ?? []) {
        const tag = localName(node);
        if (drawnResources.has(tag)) cost = Math.max(cost, visit(node, depth + 1).cost);
        // Nothing inside these can refer to more drawing.
        else if (plainResources.has(tag)) cost = Math.max(cost, 1 + node.children.length);
      }
    return cost;
  }
  function applied(node: XmlNode) {
    const lists = [authored.get(node), rules.get("")];
    if (rules.size && node.name !== "#text") {
      const tag = localName(node).toLowerCase();
      for (const name of [tag, ...(derivedTags[tag] ?? [])]) lists.push(rules.get(name));
      if (node.attrs.id !== undefined) lists.push(rules.get(`#${node.attrs.id}`));
      for (const name of new Set(node.attrs.class?.split(/[ \t\n\r\f]+/)))
        lists.push(rules.get(`.${name}`));
    }
    return lists;
  }
  function visit(node: XmlNode, depth: number): Weight {
    const known = weights.get(node);
    if (known) return known;
    if (depth > 1_000) return unbounded;
    // Reaching an unfinished element again is a cycle. Browsers cut it at different places.
    weights.set(node, unbounded);
    const tag = localName(node);
    let count = ownWeight(node);
    let points =
      stylePoints +
      (tag === "line" ? 2 : 0) +
      pathParts(node.attrs.d ?? "") +
      pathParts(node.attrs.points ?? "");
    let cost = count + input.image(node);
    const add = (other: Weight) => {
      count += other.count;
      points += other.points;
      cost += other.cost;
    };
    for (const child of node.children) add(visit(child, depth + 1));
    const href = (node.attrs.href ?? node.attrs["xlink:href"])?.trim();
    if (input.copies && href?.startsWith("#") && (tag === "use" || tag === "pattern"))
      add(byName(href, depth));
    if (node.name !== "#text")
      for (const list of applied(node))
        for (const reference of list ?? []) {
          if (++lookups > 1_000_000) return unbounded;
          const each = target(reference.url, depth);
          const spread = reference.spread === "element" && inherited ? "paint" : reference.spread;
          cost +=
            spread === "element" ? each : times(spread === "paint" ? count : count + points, each);
        }
    const weight = { count, points, cost };
    weights.set(node, weight);
    return weight;
  }
  return { own, cost: visit(input.root, 0).cost };
}
