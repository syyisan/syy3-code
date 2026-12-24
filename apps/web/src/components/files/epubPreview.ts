import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import { sha1 } from "@noble/hashes/legacy";
import { GENERIC_MIME_TYPES } from "@t3tools/shared/image";
import { graphemeCutIndex } from "@t3tools/shared/String";
import { parseUrl } from "@t3tools/shared/url";
import type JSZip from "jszip";
import { base64Bytes } from "../../lib/base64";
import {
  archivePath,
  escape,
  find,
  previewImageSize,
  parseXml,
  text,
  type XmlNode,
} from "./documentPreviewXml";
import { officeXmlDecoder } from "./officeArchive";
import { externalUrl } from "./office/links";
import {
  coversScreen,
  cssUnescape,
  isDrawingProperty,
  readPresentation,
  rewriteCss,
  rewriteDeclarations,
  StyleIndex,
  type StyledElement,
} from "./epubCss";
import { referenceId, safeId } from "./epubIds";
import {
  type EpubElement,
  type EpubNode,
  type EpubReference,
  holdUnstable,
  limitCopies,
  pathParts,
  printMarkup,
  voidTags,
} from "./epubMarkup";
import { mediaFragment, mediaTime, ttmlCaptions } from "./epubMedia";
import type { EpubLocation, EpubNarrationCue, EpubPage } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";

const htmlTags = new Set(
  "a abbr acronym address article aside audio b bdi bdo big blockquote canvas caption center cite code col colgroup dd del details dfn div dl dt em figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup i ins kbd li main mark nav ol p pre q rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var video".split(
    " ",
  ),
);
const formTags = new Set(
  "button datalist fieldset input label legend meter optgroup option output progress select textarea".split(
    " ",
  ),
);
const staticControls = new Set(["button", "input", "select", "textarea"]);
const svgTags = new Set(
  (
    "svg g a defs desc title path rect circle ellipse line polyline polygon text tspan image use symbol switch textPath clipPath mask pattern marker linearGradient radialGradient stop " +
    "filter feGaussianBlur feColorMatrix feSpecularLighting feDiffuseLighting feDistantLight fePointLight feSpotLight feComposite feOffset feComponentTransfer feFuncA feFuncR feFuncG feFuncB feFlood feBlend feMerge feMergeNode feDropShadow " +
    "feMorphology feTurbulence feDisplacementMap feConvolveMatrix feTile"
  ).split(" "),
);
const mathTags = new Set(
  (
    "math mrow mi mn mo mtext ms mspace mfrac msqrt mroot mstyle merror mpadded mphantom mfenced menclose " +
    "msub msup msubsup munder mover munderover mmultiscripts mprescripts none mtable mtr mtd semantics " +
    "mlongdiv mstack msgroup msrow msline mscarries mscarry"
  ).split(" "),
);
const omitted = new Set([
  "head",
  "script",
  "style",
  "iframe",
  "embed",
  "foreignObject",
  "annotation",
  "annotation-xml",
  "template",
  "noscript",
]);
const commonAttrs = [
  "id",
  "class",
  "lang",
  "dir",
  "title",
  "role",
  "aria-label",
  "aria-labelledby",
  "aria-describedby",
  "aria-hidden",
  "epub:type",
  "hidden",
];
const commonAttrSet = new Set(commonAttrs);
const htmlAttrs = [
  "align",
  "alt",
  "border",
  "cellpadding",
  "cellspacing",
  "frame",
  "rules",
  "valign",
  "colspan",
  "rowspan",
  "span",
  "scope",
  "type",
  "headers",
  "start",
  "reversed",
  "value",
  "open",
  "width",
  "height",
];
const formAttrs = [
  ...htmlAttrs,
  "checked",
  "cols",
  "disabled",
  "for",
  "high",
  "label",
  "list",
  "low",
  "max",
  "min",
  "multiple",
  "optimum",
  "placeholder",
  "rows",
  "selected",
  "size",
  "step",
];
const svgAttrs = (
  "x y x1 x2 y1 y2 cx cy r rx ry dx dy width height viewBox preserveAspectRatio transform d points " +
  "fill fill-rule fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset " +
  "stroke-linecap stroke-linejoin stroke-miterlimit opacity display visibility color font-size " +
  "font-family font-weight font-style text-anchor textLength lengthAdjust dominant-baseline letter-spacing word-spacing text-decoration rotate " +
  "gradientUnits gradientTransform spreadMethod fx fy fr offset stop-color stop-opacity clip-path " +
  "clip-rule clipPathUnits mask maskUnits maskContentUnits patternUnits patternContentUnits patternTransform startOffset " +
  "marker-start marker-mid marker-end markerWidth markerHeight markerUnits refX refY orient " +
  "filter filterUnits primitiveUnits stdDeviation in in2 result type values color-interpolation-filters flood-color flood-opacity mode " +
  "kernelUnitLength surfaceScale specularExponent specularConstant lighting-color azimuth elevation operator slope intercept tableValues amplitude exponent " +
  "diffuseConstant z pointsAtX pointsAtY pointsAtZ limitingConeAngle k1 k2 k3 k4 " +
  "radius baseFrequency numOctaves seed stitchTiles scale xChannelSelector yChannelSelector order kernelMatrix divisor bias targetX targetY edgeMode preserveAlpha"
).split(" ");
const mathAttrs = (
  "display displaystyle mathvariant mathsize mathcolor mathbackground accent accentunder columnalign " +
  "columnlines columnspacing rowalign rowlines rowspacing rowspan columnspan depth height width " +
  "linethickness lspace rspace stretchy fence separator symmetric minsize maxsize movablelimits " +
  "notation scriptlevel largeop form open close separators frame longdivstyle position shift length crossout"
).split(" ");

const attrOrder = (list: readonly string[]) => {
  const order = new Map<string, number>();
  for (const key of list) if (!order.has(key)) order.set(key, order.size);
  return order;
};
const htmlAttrOrder = attrOrder(htmlAttrs);
const formAttrOrder = attrOrder(formAttrs);
const svgAttrOrder = attrOrder(svgAttrs);
const mathAttrOrder = attrOrder(mathAttrs);
const emptyAttrOrder: ReadonlyMap<string, number> = new Map();

const images: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
const rasterMimeByFirstByte: Partial<Record<number, string>> = {
  0x89: images.png,
  0xff: images.jpg,
  0x47: images.gif,
  0x52: images.webp,
};
const imageTypes = new Set([...Object.values(images), "image/svg+xml"]);
const fonts: Record<string, string> = {
  otf: "font/otf",
  ttf: "font/ttf",
  woff: "font/woff",
  woff2: "font/woff2",
};
const fontMimeBySignature = new Map([
  ["OTTO", fonts.otf],
  ["\0\x01\0\0", fonts.ttf],
  ["wOFF", fonts.woff],
  ["wOF2", fonts.woff2],
]);
// Webfont generators still label data URL fonts with these older names.
const legacyFonts: Record<string, string> = {
  "application/vnd.ms-opentype": "font/otf",
  "application/x-font-opentype": "font/otf",
  "font/opentype": "font/otf",
  "application/font-sfnt": "font/ttf",
  "application/x-font-ttf": "font/ttf",
  "application/x-font-truetype": "font/ttf",
  "font/truetype": "font/ttf",
  "application/font-woff": "font/woff",
  "application/x-font-woff": "font/woff",
  "application/font-woff2": "font/woff2",
};
// Browsers and older tools also label JPEG data URLs, manifest items, and objects image/jpg.
const legacyImages: Record<string, string> = { "image/jpg": "image/jpeg" };
function normalizeImageMime(mime: string | undefined) {
  const normalized = mime?.trim().toLowerCase();
  return normalized && Object.hasOwn(legacyImages, normalized)
    ? legacyImages[normalized]!
    : normalized;
}
const audiovisual: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  wav: "audio/wav",
};
const legacyMedia: Record<string, string> = {
  "audio/mp3": "audio/mpeg",
  "audio/wave": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/x-m4a": "audio/mp4",
};
const embeddedLegacy = {
  font: legacyFonts,
  raster: legacyImages,
  media: legacyMedia,
} as const;
const embeddedTypes = {
  font: Object.values(fonts),
  raster: Object.values(images),
  media: [...Object.values(audiovisual), "audio/webm"],
} as const;
function sniffMediaMime(
  bytes: Uint8Array,
  decoded: string,
  expectedMime: string | undefined,
): string | undefined {
  if (bytes.length >= 12 && decoded.startsWith("RIFF") && decoded.slice(8, 12) === "WAVE")
    return "audio/wav";
  if (bytes.length >= 4 && decoded.startsWith("OggS")) {
    if (expectedMime === "audio/ogg" || expectedMime === "video/ogg") return expectedMime;
    return decoded.slice(0, 64).includes("\x80theora") ? "video/ogg" : "audio/ogg";
  }
  if (bytes.length >= 8 && decoded.slice(4, 8) === "ftyp") {
    const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    if (boxSize >= 8 && boxSize <= bytes.length && boxSize % 4 === 0) {
      if (expectedMime === "audio/mp4" || expectedMime === "video/mp4") return expectedMime;
      return decoded.slice(8, 12) === "M4A " ? "audio/mp4" : "video/mp4";
    }
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  )
    return expectedMime === "audio/webm" ? "audio/webm" : "video/webm";
  if (
    (bytes.length >= 10 &&
      decoded.startsWith("ID3") &&
      bytes[3]! < 0xff &&
      bytes[4]! < 0xff &&
      ((bytes[6]! | bytes[7]! | bytes[8]! | bytes[9]!) & 0x80) === 0) ||
    (bytes.length >= 4 &&
      bytes[0] === 0xff &&
      (bytes[1]! & 0xe0) === 0xe0 &&
      (bytes[1]! & 0x18) !== 0x08 &&
      (bytes[1]! & 0x06) !== 0 &&
      (bytes[2]! & 0xf0) !== 0xf0 &&
      (bytes[2]! & 0x0c) !== 0x0c)
  )
    return "audio/mpeg";
  return undefined;
}
const xhtmlTypes = new Set(["application/xhtml+xml", "text/html"]);
const tagName = (node: XmlNode) => {
  const { name } = node;
  if (name.charCodeAt(0) === 123) {
    const close = name.indexOf("}");
    return close < 0 ? name : name.slice(close + 1);
  }
  if (name.startsWith("svg:")) return name.slice(4);
  if (name.startsWith("math:")) return name.slice(5);
  return name;
};
const safeIds = (list: string) =>
  list
    .split(/[ \t\n\r\f]+/)
    .filter(Boolean)
    .map(safeId)
    .join(" ");
const attr = (name: string, value: string | undefined) =>
  value === undefined ? "" : ` ${name}="${escape(value)}"`;
const urlFragment = (href: string) => /#.*/s.exec(href.trim())?.[0] ?? "";
const extension = (path: string) => path.split(".").at(-1)?.toLowerCase() ?? "";
const normalizeTitleSpace = (value: string) => value.replace(/\s+/g, " ").trim();
const shortTitle = (value: string) => {
  const characters = Array.from(normalizeTitleSpace(value).slice(0, 122));
  let end = 0;
  for (let length = 0; end < characters.length; end++) {
    length += characters[end]!.length;
    if (length > 120) break;
  }
  return characters.slice(0, graphemeCutIndex(characters, end)).join("") || undefined;
};

// An epub:switch shows its first supported case, or else its default.
const switchBranch = (node: XmlNode) =>
  node.children.find((child) => {
    if (child.name !== "epub:case" || child.attrs["required-modules"]?.trim()) return false;
    const required = child.attrs["required-namespace"]?.trim();
    return (
      required === "http://www.w3.org/1998/Math/MathML" || required === "http://www.w3.org/2000/svg"
    );
  }) ?? node.children.find((child) => child.name === "epub:default");

const mathGroup = (part: XmlNode[]) => {
  const value = part.map(navLabelText).join("").trim();
  return /^[\p{L}\p{N}.,]*$/u.test(value) ? value : `(${value})`;
};

// Only a plain number or sign, not a fraction or another script, whose digits would run together.
const plainMath = (node: XmlNode): boolean =>
  node.name === "#text" ||
  (/^(?:mn|mo|mi|mrow)$/.test(tagName(node)) && node.children.every(plainMath));

const isAriaHidden = (node: XmlNode) => node.attrs["aria-hidden"]?.trim().toLowerCase() === "true";

// MathML drops XML whitespace around each token; an authored no-break space still parts digits.
const plainMathText = (node: XmlNode): string => {
  if (node.name === "#text")
    return node.text
      .split(/[ \t\r\n]+/)
      .filter(Boolean)
      .join(" ");
  return isAriaHidden(node) ? "" : node.children.map(plainMathText).join("");
};

// A plain-text title cannot place an XHTML ruby reading above its base, so keep it in
// brackets, as an <rp> fallback would, unless the book already gives <rp> brackets.
function rubyText(node: XmlNode, part: (node: XmlNode) => string): string {
  const parts = node.children.filter((child) => child.name !== "#text" || child.text.trim());
  return node.children
    .map((child) => {
      const value = part(child);
      const rtc = child.name === "rtc";
      if ((child.name !== "rt" && !rtc) || !value.trim()) return value;
      if (rtc && child.children.some((c) => c.name === "rp")) return value;
      const at = parts.indexOf(child);
      const before = parts[at - 1]?.name === "rp";
      const after = parts[at + 1]?.name === "rp";
      // A lone <rp> beside an <rtc> closes or opens the <rt> brackets next to it.
      return (rtc ? before && after : before || after) ? value : `(${value})`;
    })
    .join("");
}

function navLabelText(node: XmlNode): string {
  return isAriaHidden(node) ? "" : labelText(node);
}

// An element that aria-labelledby references directly names the link even when it is aria-hidden.
function labelText(node: XmlNode): string {
  if (node.name === "br") return " ";
  if (node.name === "epub:switch")
    return switchBranch(node)?.children.map(navLabelText).join("") ?? "";
  if (node.name === "ruby") return rubyText(node, navLabelText);
  // Leave out what the page never shows, such as a MathML annotation (the formula's TeX source), a
  // script, or an SVG's metadata and description.
  const tag = tagName(node);
  if (omitted.has(tag) || tag === "metadata" || tag === "desc") return "";
  // Pandoc's $5\,\mathrm{kg}$ and $x=1 \quad y=2$ space their parts with <mspace>. Keep a space
  // where it has a positive width, as the page shows, so the title does not read 5kg or x=1y=2.
  if (tag === "mspace") {
    const width = node.attrs.width?.trim() ?? "";
    if (/^(?:(?:very){0,2}(?:thin|thick)|medium)mathspace$/.test(width)) return " ";
    const length = /^\+?((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([a-z]+)$/i.exec(width);
    const unit =
      /^(?:px|in|cm|mm|pt|pc|q|r?(?:em|ex|ch|cap|ic|lh)|(?:[sld]?v|cq)(?:[whib]|min|max))$/i;
    return length && Number(length[1]) > 0 && unit.test(length[2]!) ? " " : "";
  }
  if (node.name === "img")
    return node.attrs.alt?.trim() ? node.attrs.alt : (node.attrs.title ?? "");
  // A plain-text title keeps the 2 of m² and H₂O raised or lowered, as the page shows it.
  const only = node.children.length === 1 ? node.children[0] : undefined;
  if (only?.name === "#text") {
    const number = scriptNumber(tag, only.text);
    if (number) return number;
  }
  // A MathML script such as Pandoc's $x^2$ or $\mathrm{SO}_4^{2-}$ reads the same way.
  if (tag === "msup" || tag === "msub" || tag === "msubsup") {
    const [base, ...scripts] = node.children.filter((child) => child.name !== "#text");
    const kinds: ("sup" | "sub")[] =
      tag === "msubsup" ? ["sub", "sup"] : [tag === "msup" ? "sup" : "sub"];
    const numbers = scripts.map((script, index) => {
      const kind = kinds[index];
      return kind && plainMath(script)
        ? scriptNumber(kind, plainMathText(script).trim())
        : undefined;
    });
    if (base && scripts.length === kinds.length && numbers.every(Boolean))
      return navLabelText(base) + numbers.join("");
  }
  // Pandoc's $\frac{1}{2}$ and $\sqrt{2}$ read 1/2 and √2, not as digits run together.
  if (tag === "msqrt") return `√${mathGroup(node.children)}`;
  // $\sqrt[3]{125}$ reads ³√125, not 1253, when the index is a plain number.
  if (tag === "mroot") {
    const [base, index, extra] = node.children.filter((child) => child.name !== "#text");
    const value = index && !extra && plainMath(index) ? plainMathText(index).trim() : "";
    const number = value ? scriptNumber("sup", value) : undefined;
    if (base && number) return `${number}√${mathGroup([base])}`;
  }
  if (tag === "mfrac") {
    const [top, bottom, extra] = node.children.filter((child) => child.name !== "#text");
    if (top && bottom && !extra) {
      // Without a bar it is no division: Pandoc's $\binom{6}{3}$ reads (6 3).
      if (parseFloat(node.attrs.linethickness ?? "1") === 0)
        return `${navLabelText(top)} ${navLabelText(bottom)}`.trim();
      return `${mathGroup([top])}/${mathGroup([bottom])}`;
    }
  }
  // Pandoc's $\begin{pmatrix}1 & 23\\ 4 & 5\end{pmatrix}$ reads (1 23; 4 5), not (12345).
  if (tag === "mtable" || tag === "mtr") {
    let text = "";
    for (const child of node.children) {
      const part = navLabelText(child).trim();
      if (!part) continue;
      // Aligned equations split a=b into two cells that the page draws without a gap.
      const flush = /padding-left:\s*0(?![.\d])/.test(child.attrs.style ?? "");
      if (text) text += tag === "mtable" ? "; " : flush ? "" : " ";
      text += part;
    }
    return text;
  }
  if (node.name === "#text") return node.text;
  const parts = node.children.map(navLabelText);
  // As in the document text, a MathML space only parts a word or number from the next one; beside
  // an operator it is left out, so $a \, + b$ reads a+b.
  const after: string[] = [];
  for (let index = parts.length - 1, next = ""; index >= 0; index--) {
    after[index] = next;
    next = parts[index]!.trimStart().slice(0, 1) || next;
  }
  let before = "";
  parts.forEach((part, index) => {
    if (part === " " && tagName(node.children[index]!) === "mspace") {
      const next = after[index]!;
      if (
        (before && !/[\p{L}\p{M}\p{Nd})]/u.test(before)) ||
        (next && !/[\p{L}\p{Nd}(]/u.test(next))
      )
        parts[index] = "";
    }
    before = part.trimEnd().slice(-1) || before;
  });
  return parts.join("");
}

// A hidden element that names a link is read whole, so the hidden parts inside it count too.
const withoutAriaHidden = (node: XmlNode): XmlNode => ({
  ...node,
  attrs: { ...node.attrs, "aria-hidden": "false" },
  children: node.children.map(withoutAriaHidden),
});

// Resolve references once per navigation document, including labels after the table of contents.
function navLinkTitles(root: XmlNode, links: XmlNode[]) {
  const requested = new Set(
    links.flatMap((link) => link.attrs["aria-labelledby"]?.split(/\s+/) ?? []),
  );
  requested.delete("");
  const titles = new Map<string, string>();
  function visit(node: XmlNode, insideHidden: boolean) {
    if (omitted.has(tagName(node))) return;
    const hidden = insideHidden || isAriaHidden(node) || node.attrs.hidden !== undefined;
    const id = node.attrs.id;
    if (id && requested.delete(id)) {
      // A referenced element names itself by its own aria-label before its contents.
      const title =
        normalizeTitleSpace(node.attrs["aria-label"] ?? "") ||
        normalizeTitleSpace(labelText(hidden ? withoutAriaHidden(node) : node));
      if (title) titles.set(id, title.slice(0, 122));
    }
    if (requested.size) for (const child of node.children) visit(child, hidden);
  }
  if (requested.size) visit(root, false);
  return (link: XmlNode) => {
    const refs = link.attrs["aria-labelledby"]?.split(/\s+/) ?? [];
    return shortTitle(
      [...new Set(refs)]
        .map((id) => titles.get(id))
        .filter(Boolean)
        .join(" "),
    );
  };
}

async function readXmlText(archive: JSZip, path: string) {
  const bytes = await archive.file(path)?.async("uint8array");
  if (!bytes || bytes.length > 8 * 1024 * 1024) throw new PreviewError({ code: "xml-invalid" });
  try {
    return officeXmlDecoder(bytes).decode(bytes);
  } catch (cause) {
    if (cause instanceof RangeError) throw new PreviewError({ code: "xml-invalid" });
    throw cause;
  }
}

// An @import condition is an optional layer, an optional supports() and a media query list.
function importCondition(condition: string) {
  const layer = /^layer(?:\(\s*([^\s(){};]+)\s*\)|(?![\w(-]))\s*/i.exec(condition);
  return {
    layer: layer ? (layer[1] ?? "") : undefined,
    ...supportsCondition(condition.slice(layer?.[0].length ?? 0)),
  };
}

function supportsCondition(condition: string): { supports?: string; media: string } {
  if (!/^supports\(/i.test(condition)) return { media: condition };
  let depth = 0;
  for (let i = 8; i < condition.length; i++) {
    if (condition[i] === "(") depth++;
    else if (condition[i] === ")" && --depth === 0)
      return { supports: condition.slice(9, i), media: condition.slice(i + 1).trim() };
  }
  return { media: condition };
}

function archiveEntryPath(archive: JSZip, base: string, href: string) {
  const path = archivePath(base, href);
  if (path && archive.file(path)) return path;
  const literal = archivePath(base, href.replaceAll("%", "%25"));
  return literal && archive.file(literal) ? literal : null;
}

function localPath(archive: JSZip, base: string, href: string) {
  // Nonbreaking spaces can belong to a filename. Only fall back to the
  // more permissive trim when the literal name is missing.
  return (
    archiveEntryPath(archive, base, trimAsciiWhitespace(href)) ??
    archiveEntryPath(archive, base, href.trim())
  );
}

function dimensions(width: number, height: number) {
  return width >= 1 && height >= 1 && width <= 16_384 && height <= 16_384
    ? { width, height }
    : undefined;
}

function viewport(root: XmlNode) {
  const content = find(root, "meta").find((node) => node.attrs.name === "viewport")?.attrs.content;
  if (!content) return;
  return dimensions(
    Number(/\bwidth\s*=\s*([\d.]+)/i.exec(content)?.[1]),
    Number(/\bheight\s*=\s*([\d.]+)/i.exec(content)?.[1]),
  );
}

function svgViewport(node: XmlNode) {
  const [, , width, height] = (node.attrs.viewBox ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  return (
    dimensions(
      Number(node.attrs.width?.replace(/px$/i, "")),
      Number(node.attrs.height?.replace(/px$/i, "")),
    ) ?? dimensions(width ?? 0, height ?? 0)
  );
}

// How many elements the references of one chapter, with its SVG images, may add to what it holds.
const MAX_COPIES = 100_000;

interface DocumentStyles {
  readonly index: StyleIndex;
  readonly elements: ReadonlyMap<XmlNode, StyledElement>;
}
interface SourceDocument {
  readonly path: string;
  readonly styles: DocumentStyles;
}
const classNames = (node: XmlNode) => node.attrs.class?.split(/[ \t\n\r\f]+/).filter(Boolean) ?? [];
// Elements the sanitizer or the HTML parser can make from an authored one.
const derivedTags: Record<string, readonly string[]> = {
  object: ["img"],
  form: ["div"],
  tr: ["tbody"],
  col: ["colgroup"],
  mfenced: ["mrow", "mo"],
};
function indexStyles(root: XmlNode): DocumentStyles {
  const index = new StyleIndex();
  const elements = new Map<XmlNode, StyledElement>();
  function add(node: XmlNode, parent?: StyledElement, previous?: StyledElement) {
    const tag = tagName(node).toLowerCase();
    const element = {
      tags: [tag, ...(derivedTags[tag] ?? [])],
      classes: classNames(node),
      id: node.attrs.id,
      parent,
      previous,
    };
    index.add(element);
    elements.set(node, element);
    return element;
  }
  add(root);
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    const parent = elements.get(node);
    let previous: StyledElement | undefined;
    for (const child of node.children) {
      if (child.name === "#text") continue;
      previous = add(child, parent, previous);
      pending.push(child);
    }
  }
  return { index, elements };
}
const idLists = new Set(["aria-labelledby", "aria-describedby", "headers", "for", "list"]);

function toBase64(bytes: Uint8Array & { toBase64?: () => string }) {
  if (bytes.toBase64) return bytes.toBase64();
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

const idpfObfuscation = "http://www.idpf.org/2008/embedding";
const adobeObfuscation = "http://ns.adobe.com/pdf/enc#RC";

/** A ZIP file ends with its directory, which has the name, size and checksum of every entry. */
export const epubId = (bytes: ArrayBuffer) =>
  `${bytes.byteLength}-${toBase64(sha1(new Uint8Array(bytes).slice(-256 * 1024)))}`;

export async function openEpub(archive: JSZip) {
  if (archive.file("META-INF/license.lcpl")) throw new PreviewError({ code: "epub-drm" });
  const algorithms = new Map<string, string>();
  const encryption = await optionalXml("META-INF/encryption.xml");
  if (encryption) {
    const ns = "{http://www.w3.org/2001/04/xmlenc#}";
    for (const node of find(encryption, ns + "EncryptedData")) {
      const algorithm = find(node, ns + "EncryptionMethod")[0]?.attrs.Algorithm;
      if (!algorithm) continue;
      if (algorithm !== idpfObfuscation && algorithm !== adobeObfuscation)
        throw new PreviewError({ code: "epub-drm" });
      const uri = find(node, ns + "CipherReference")[0]?.attrs.URI;
      const path = uri && localPath(archive, "", uri);
      if (path) algorithms.set(path, algorithm);
    }
  }
  if (!archive.file("META-INF/container.xml")) throw new PreviewError({ code: "epub-no-package" });
  const container = parseXml(await readXmlText(archive, "META-INF/container.xml"));
  const fullPath = find(container, "rootfile")[0]?.attrs["full-path"] ?? "";
  // Surrounding spaces can belong to the ZIP entry name itself.
  const rootfile = localPath(archive, "", fullPath) ?? archiveEntryPath(archive, "", fullPath);
  if (!rootfile) throw new PreviewError({ code: "epub-no-package" });
  const packageRoot = parseXml(await readXmlText(archive, rootfile));
  const pkg = find(packageRoot, "package")[0];
  const spine = find(packageRoot, "spine")[0];
  const refs = spine ? find(spine, "itemref") : [];
  if (!refs.length || refs.length > 500) throw new PreviewError({ code: "epub-chapter-count" });

  // The XML parser keeps the whitespace around IDs and references, so both sides are trimmed.
  const manifest = new Map(
    find(packageRoot, "item").map((item) => [item.attrs.id?.trim(), item.attrs]),
  );
  const media = new Map<string, string>();
  const spineSources = new Map<
    string,
    { path: string; mime: string; narrationPath: string | null } | null
  >();
  for (const [id, item] of manifest) {
    const path = localPath(archive, rootfile, item.href ?? "");
    const mime = normalizeImageMime(item["media-type"]);
    if (path && mime) {
      media.set(path, mime);
      if (
        id &&
        (xhtmlTypes.has(mime) || mime === "image/svg+xml" || Object.values(images).includes(mime))
      ) {
        const overlay = item["media-overlay"]
          ? manifest.get(item["media-overlay"].trim())
          : undefined;
        const narrationPath =
          overlay?.["media-type"] === "application/smil+xml"
            ? localPath(archive, rootfile, overlay.href ?? "")
            : null;
        spineSources.set(id, { path, mime, narrationPath });
      }
    }
  }
  function resolveSpineSource(id: string | undefined) {
    const visited = new Set<string>();
    let source = null;
    while (id && !visited.has(id)) {
      const cached = spineSources.get(id);
      if (cached !== undefined) {
        source = cached;
        break;
      }
      visited.add(id);
      id = manifest.get(id)?.fallback?.trim();
    }
    for (const id of visited) spineSources.set(id, source);
    return source;
  }
  const layout = find(packageRoot, "meta").find(
    (node) => node.attrs.property === "rendition:layout",
  );
  const fixed = layout ? text(layout).trim() === "pre-paginated" : false;
  const chapters = refs.flatMap(({ attrs }) => {
    const idref = attrs.idref?.trim();
    const source = resolveSpineSource(idref);
    if (!source) return [];
    const properties = attrs.properties?.split(/\s+/) ?? [];
    const href = manifest.get(idref ?? "")?.href;
    return [
      {
        ...source,
        spinePath: href ? localPath(archive, rootfile, href) : null,
        linear: attrs.linear !== "no",
        fixed:
          !properties.includes("rendition:layout-reflowable") &&
          (fixed || properties.includes("rendition:layout-pre-paginated")),
      },
    ];
  });
  if (!chapters.length) throw new PreviewError({ code: "epub-no-chapters" });

  const guide = find(packageRoot, "guide")[0];
  const coverReference =
    guide && find(guide, "reference").find((node) => node.attrs.type === "cover");
  const coverPath = coverReference && localPath(archive, rootfile, coverReference.attrs.href ?? "");

  const chapterIndex = new Map<string, number>();
  for (const key of ["spinePath", "path"] as const)
    for (const [index, chapter] of chapters.entries()) {
      const path = chapter[key];
      if (path && !chapterIndex.has(path)) chapterIndex.set(path, index);
    }
  function resolve(base: string, href: string, current?: number): EpubLocation | undefined {
    const [path, fragment] = href.trim().split(/#(.*)/s);
    const samePage = !path || path.startsWith("?");
    const target = samePage ? base : localPath(archive, base, href.split("#", 1)[0]!);
    const index =
      samePage && current !== undefined ? current : target ? chapterIndex.get(target) : undefined;
    if (index === undefined) return;
    let anchor = fragment;
    if (anchor) {
      try {
        anchor = decodeURIComponent(anchor);
      } catch {
        // Some books use unescaped percent signs in IDs.
      }
    }
    return { index, ...(anchor ? { anchor } : {}) };
  }

  const chapterTitles: (string | undefined)[] = Array.from({ length: chapters.length });
  const contents = new Map<string, EpubLocation & { title: string }>();
  function addContents(
    base: string,
    href: string | undefined,
    label: XmlNode | undefined,
    referencedTitle?: string,
  ) {
    const location = href && resolve(base, href);
    if (!location || !label) return;
    const title =
      label.name === "a"
        ? (referencedTitle ??
          shortTitle(label.attrs["aria-label"] ?? "") ??
          shortTitle(navLabelText(label)) ??
          shortTitle(label.attrs.title ?? ""))
        : shortTitle(text(label));
    if (!title) return;
    const key = `${location.index}:${location.anchor ?? ""}`;
    if (contents.size < 4096 && !contents.has(key)) contents.set(key, { ...location, title });
    chapterTitles[location.index] ??= title;
  }
  const nav = [...manifest.values()].find((item) => item.properties?.split(/\s+/).includes("nav"));
  const ncx = spine?.attrs.toc ? manifest.get(spine.attrs.toc.trim()) : undefined;
  for (const item of [nav, ncx]) {
    const path = item && localPath(archive, rootfile, item.href ?? "");
    if (!path) continue;
    const navPath = path;
    const root = await optionalXml(navPath);
    if (!root) continue;
    if (item === nav) {
      const toc = find(root, "nav").find((node) =>
        node.attrs["epub:type"]?.split(/\s+/).includes("toc"),
      );
      if (toc) {
        const links = find(toc, "a");
        const referencedTitle = navLinkTitles(root, links);
        for (const link of links) addContents(path, link.attrs.href, link, referencedTitle(link));
      }
    } else {
      function walk(node: XmlNode) {
        if (node.name === "navPoint")
          addContents(
            navPath,
            node.children.find((child) => child.name === "content")?.attrs.src,
            node.children.find((child) => child.name === "navLabel"),
          );
        for (const child of node.children) walk(child);
      }
      const toc = find(root, "navMap")[0];
      if (toc) walk(toc);
    }
    if (contents.size) break;
  }

  async function optionalXml(path: string) {
    if (!archive.file(path)) return;
    try {
      return parseXml(await readXmlText(archive, path));
    } catch (cause) {
      if (!isPreviewError(cause)) throw cause;
    }
  }
  const identifier = find(packageRoot, "identifier").find(
    (node) => node.attrs.id === pkg?.attrs["unique-identifier"],
  );
  // DC elements use an expanded namespace in the shared XML parser.
  const dcIdentifier =
    pkg &&
    find(pkg, "metadata")[0]?.children.find(
      (node) =>
        node.name === "{http://purl.org/dc/elements/1.1/}identifier" &&
        node.attrs.id === pkg.attrs["unique-identifier"],
    );
  const id = identifier ?? dcIdentifier;
  const bookId = id ? text(id).replace(/[\t\n\r ]/g, "") : "";
  const idpfKey = bookId ? sha1(new TextEncoder().encode(bookId)) : undefined;
  const uuid = /^(?:urn:uuid:)?([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i.exec(
    bookId,
  )?.[1];
  const adobeKey = uuid
    ? Uint8Array.from(uuid.replaceAll("-", "").match(/../g)!, (byte) => parseInt(byte, 16))
    : undefined;

  async function page(index: number): Promise<EpubPage & { assets: string[] }> {
    const chapter = chapters[index];
    if (!chapter) throw new PreviewError({ code: "epub-no-chapters" });
    const { path, mime, fixed, narrationPath } = chapter;
    let markupSize = 0;
    let inlinedSize = 0;
    let resourceSize = 0;
    let resourceCount = 0;
    let svgDepth = 0;
    let copiesLeft = MAX_COPIES;
    const svgWeights = new Map<string, number>();
    const resources = new Map<string, string>();
    const assets: string[] = [];
    const files = new Map<string, Blob>();
    let imagePageSize: EpubPage["fixed"];
    let linkBase: string | undefined;

    // SVG images drawn again, and what references add inside each document, share one budget.
    function addCopies(count: number) {
      if (count > copiesLeft) return false;
      copiesLeft -= count;
      return true;
    }
    function asset(bytes: Uint8Array<ArrayBuffer>, mime: string) {
      if (resourceSize + bytes.length > 32 * 1024 * 1024) return "";
      resourceSize += bytes.length;
      // SVG images need self-contained assets. The desktop font policy also allows data fonts.
      if (svgDepth || mime.startsWith("font/")) return `data:${mime};base64,${toBase64(bytes)}`;
      const file = new Blob([bytes], { type: mime });
      const url = URL.createObjectURL(file);
      assets.push(url);
      files.set(url, file);
      return url;
    }
    // Repeating one inlined font or image could still multiply it, so its copies share a budget.
    // They do not count as markup: a few embedded fonts must not make a chapter unreadable.
    function inlined(url: string) {
      if (!url.startsWith("data:")) return url;
      if (inlinedSize + url.length > 48 * 1024 * 1024) return "";
      inlinedSize += url.length;
      markupSize -= url.length;
      return url;
    }
    function bounded(value: string) {
      markupSize += value.length;
      if (markupSize > 16 * 1024 * 1024) throw new PreviewError({ code: "rendered-too-large" });
      return value;
    }

    function embeddedAsset(source: string, kind: "raster" | "font" | "media"): string {
      const bare = source.split("#", 1)[0]!;
      const header =
        /^data:([\w.+-]+\/[\w.+-]+)?(?:;[ \t]*[\w.+-]+=(?:(?:[\w.+-]|%[0-9a-f]{2})+|"[^",;\\\r\n]*"))*;[ \t]*base64[ \t]*,/i.exec(
          bare,
        );
      if (!header) return "";
      // Browsers sniff a generic data URL's bytes; Fontello's embedded font CSS relies on it.
      const type = header[1]?.toLowerCase();
      const declared = type && !GENERIC_MIME_TYPES.has(type) ? type : undefined;
      const legacy = embeddedLegacy[kind];
      const expectedMime =
        declared && (Object.hasOwn(legacy, declared) ? legacy[declared] : declared);
      if (expectedMime && !embeddedTypes[kind].includes(expectedMime)) return "";
      const cacheKey = `${kind}:${svgDepth ? "embedded:" : "blob:"}${bare}`;
      const existing = resources.get(cacheKey);
      if (existing !== undefined) return existing;
      if (++resourceCount > 2048) return "";
      resources.set(cacheKey, "");
      const maxBytes = Math.min(
        (kind === "raster" ? 4 : 24) * 1024 * 1024,
        32 * 1024 * 1024 - resourceSize,
      );
      const rawBase64 = bare.slice(header[0].length);
      let bytes: Uint8Array<ArrayBuffer>;
      try {
        const base64 = (
          rawBase64.includes("%") ? decodeURIComponent(rawBase64) : rawBase64
        ).replace(/[\t\n\f\r ]/g, "");
        if (base64.length > Math.ceil(maxBytes / 3) * 4) return "";
        bytes = base64Bytes(base64);
      } catch {
        return "";
      }
      if (bytes.length > maxBytes) return "";
      const headerBytes = String.fromCharCode(...bytes.subarray(0, 64));
      let mime: string | undefined;
      if (kind === "font" && bytes.length >= 12)
        mime = fontMimeBySignature.get(headerBytes.slice(0, 4));
      else if (kind === "raster" && previewImageSize(bytes))
        mime = rasterMimeByFirstByte[bytes[0]!];
      else if (kind === "media") mime = sniffMediaMime(bytes, headerBytes, expectedMime);
      if (!mime || (expectedMime && expectedMime !== mime)) return "";
      const url = asset(bytes, mime);
      resources.set(cacheKey, url);
      return url;
    }

    async function resource(target: string | null, uses = 1): Promise<string> {
      if (!target) return "";
      const ext = extension(target);
      const type = media.get(target);
      const isSvg = ext === "svg" || type === "image/svg+xml";
      if (isSvg && !uses) return "";
      const cacheKey = `${svgDepth ? "embedded:" : "blob:"}${target}`;
      const existing = resources.get(cacheKey);
      if (existing !== undefined)
        return existing && addCopies(uses * (svgWeights.get(target) ?? 0)) ? existing : "";
      if (++resourceCount > 2048 || resourceSize >= 32 * 1024 * 1024) return "";
      // Mark the resource before descending into an SVG so references cannot cycle.
      resources.set(cacheKey, "");
      const imageType = Object.hasOwn(images, ext) ? images[ext] : undefined;
      const fontType = Object.hasOwn(fonts, ext) ? fonts[ext] : undefined;
      if (isSvg) {
        if (svgDepth >= 8) return "";
        const svg = (await optionalXml(target))?.children.find((node) => tagName(node) === "svg");
        if (!svg) return "";
        const source = { path: target, styles: indexStyles(svg) };
        svgDepth++;
        let css = "";
        const drawn = { count: 0 };
        for (const style of find(svg, "svg:style")) {
          const authored = text(style).replace(/^\uFEFF/, "");
          if (authored.length > 256 * 1024) continue;
          const rewritten = await styleSheet(authored, source, style.attrs.media, target, drawn);
          css += `<style${attr("media", style.attrs.media)}>${escape(rewritten)}</style>`;
        }
        const nodes: EpubNode[] = [];
        await render(svg, source, nodes);
        svgDepth--;
        const { added, cost } = limitCopies(nodes, copiesLeft);
        addCopies(added);
        svgWeights.set(target, cost + drawn.count);
        let markup = printMarkup(nodes);
        if (css) markup = `${markup.slice(0, -6)}${css}</svg>`;
        const url = asset(new TextEncoder().encode(markup), "image/svg+xml");
        resources.set(cacheKey, url);
        return addCopies((uses - 1) * (cost + drawn.count)) ? url : "";
      }
      const raster = type && Object.values(images).includes(type) ? type : imageType;
      const font =
        (type && Object.hasOwn(legacyFonts, type) ? legacyFonts[type] : undefined) ??
        (type && Object.values(fonts).includes(type) ? type : fontType);
      const playback =
        type && Object.values(audiovisual).includes(type)
          ? type
          : Object.hasOwn(audiovisual, ext)
            ? audiovisual[ext]
            : undefined;
      const mimeType = raster ?? font ?? playback;
      const entry = mimeType && archive.file(target);
      if (!entry) return "";
      const bytes = new Uint8Array(await entry.async("arraybuffer"));
      if (bytes.length > (raster ? 4 : 24) * 1024 * 1024) return "";
      if (raster) {
        const size = previewImageSize(bytes);
        if (!size) return "";
        if (target === path) imagePageSize = dimensions(size.width, size.height);
      }
      const algorithm = algorithms.get(target);
      if (algorithm) {
        const key =
          algorithm === idpfObfuscation
            ? idpfKey
            : algorithm === adobeObfuscation
              ? adobeKey
              : undefined;
        if (!font || !key) return "";
        const length = Math.min(bytes.length, key === idpfKey ? 1040 : 1024);
        for (let i = 0; i < length; i++) bytes[i] = bytes[i]! ^ key[i % key.length]!;
      }
      const url = asset(bytes, mimeType);
      resources.set(cacheKey, url);
      return url;
    }

    async function captions(target: string | null) {
      if (!target) return "";
      const key = `caption:${target}`;
      const cached = resources.get(key);
      if (cached !== undefined) return cached;
      resources.set(key, "");
      const entry = archive.file(target);
      if (!entry || ++resourceCount > 2048) return "";
      const bytes = await entry.async("uint8array");
      if (bytes.length > 1024 * 1024) return "";
      const type = media.get(target);
      const ext = extension(target);
      let content;
      if (
        type === "application/ttml+xml" ||
        type === "application/ttaf+xml" ||
        ext === "ttml" ||
        ext === "dfxp"
      ) {
        try {
          content = ttmlCaptions(parseXml(officeXmlDecoder(bytes).decode(bytes)));
        } catch (cause) {
          if (!isPreviewError(cause) && !(cause instanceof RangeError)) throw cause;
          return "";
        }
      } else {
        content = new TextDecoder().decode(bytes);
      }
      if (!/^WEBVTT(?:[ \t\r\n]|$)/.test(content)) return "";
      const url = asset(new TextEncoder().encode(content), "text/vtt");
      resources.set(key, url);
      return url;
    }

    async function narration() {
      if (!narrationPath) return [];
      const overlay = await optionalXml(narrationPath);
      if (!overlay) return [];
      const cues: EpubNarrationCue[] = [];
      for (const par of find(overlay, "smil:par").slice(0, 4096)) {
        const audio = par.children.find((child) => child.name === "smil:audio");
        const target = par.children.find((child) => child.name === "smil:text")?.attrs.src;
        const textPath = target?.split("#", 1)[0];
        if (!textPath || localPath(archive, narrationPath, textPath) !== path || !audio) continue;
        const begin = mediaTime(audio.attrs.clipBegin) ?? 0;
        const end = mediaTime(audio.attrs.clipEnd);
        if (end !== undefined && end <= begin) continue;
        const src = await resource(localPath(archive, narrationPath, audio.attrs.src ?? ""));
        if (!src) continue;
        const anchor = target && resolve(narrationPath, target)?.anchor;
        cues.push({
          src,
          begin,
          ...(end === undefined ? {} : { end }),
          ...(anchor ? { anchor } : {}),
        });
      }
      return cues;
    }

    async function cssAsset(href: string, base: string, uses: number) {
      const embedded = /^data:/i.test(href);
      const url = inlined(
        embedded
          ? embeddedAsset(href, /^data:image\//i.test(href) ? "raster" : "font")
          : await resource(localPath(archive, base, href), uses),
      );
      return url && !embedded ? url + urlFragment(href) : url;
    }
    async function styleSheet(
      css: string,
      { styles }: SourceDocument,
      media: string | undefined,
      base: string,
      drawn = { count: 0 },
    ) {
      return bounded(
        await rewriteCss(css, {
          index: styles.index,
          applies: coversScreen(media),
          resolve: async (href, uses) => {
            const url = await cssAsset(href, base, uses);
            if (url && !/^data:/i.test(href))
              drawn.count += uses * (svgWeights.get(localPath(archive, base, href) ?? "") ?? 0);
            return url;
          },
        }),
      );
    }

    const styles: { css: string; media: string }[] = [];
    const stylePaths = new Set<string>();
    let styleBytes = 0;
    let anonymousLayers = 0;
    // Media queries cannot be joined with "and" ("screen and print" is invalid), so an import's
    // media under an outer query, and any supports(), nest as blocks around the imported sheet.
    async function addStyle(
      source: SourceDocument,
      css: string,
      base: string,
      query = "",
      depth = 0,
      nested: readonly string[] = [],
    ): Promise<void> {
      styleBytes += css.length;
      if (depth >= 8 || styleBytes > 1024 * 1024 || styles.length >= 64) return;
      css = css.replace(/^\uFEFF/, "").replace(/^\s*@charset\s+["'][^"']+["']\s*;/i, "");
      // `@layer a, b;` may precede `@import`, so it waits here until the first import that runs.
      let layers =
        /^(?:(?=((?:\s|\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/)*))\1@layer(?=\s|\/\*)(?=((?:\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/|[^;{}"'/])*))\2;)*/i.exec(
          css,
        )![0];
      css = css.slice(layers.length);
      // `(?=(x))\1` makes the target and the tail atomic; backtracking into them is quadratic.
      const prelude =
        /^\s*(?:\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/\s*)*@import\s+(?:url\(\s*)?(?:"(?=((?:\\[\s\S]|[^"\\])+))\1"|'(?=((?:\\[\s\S]|[^'\\])+))\2'|(?=((?:\\(?:[\da-f]{6}|[\da-f]{1,5}(?![\da-f]))(?:\r\n|[ \t\r\n\f])?|\\[^\da-f]|[^\s;)\\])+))\3)(?=(\s*\)?\s*([^;]*)))\4;/i;
      for (let match = prelude.exec(css); match; match = prelude.exec(css)) {
        css = css.slice(match[0].length);
        const target = localPath(
          archive,
          base,
          cssUnescape(match[1] ?? match[2] ?? match[3] ?? ""),
        );
        const { layer, supports, media } = importCondition(match[5]?.trim() ?? "");
        if (target && !stylePaths.has(target)) {
          if (layers) {
            const block = nested.reduceRight((inner, prelude) => `${prelude}{${inner}}`, layers);
            styles.push({ css: await styleSheet(block, source, query, base), media: query });
            layers = "";
          }
          stylePaths.add(target);
          const imported = await archive.file(target)!.async("string");
          await addStyle(source, imported, target, query || media, depth + 1, [
            ...nested,
            ...(supports === undefined ? [] : [`@supports (${supports})`]),
            ...(query && media ? [`@media ${media}`] : []),
            // Innermost, so the layer is only declared when the conditions match. A sheet with its own
            // imports is emitted in several blocks, and each bare `@layer{}` would be a separate layer.
            ...(layer === undefined
              ? []
              : [`@layer ${layer || `--t3-epub-anonymous-${anonymousLayers++}`}`]),
          ]);
          stylePaths.delete(target);
        }
      }
      css = layers + css;
      if (css.trim()) {
        // @namespace is invalid inside conditional rules, so it stays ahead of the nested blocks.
        const namespaces =
          /^(?:\s*(?:\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/\s*)*@namespace\s[^;{]*;)*/i.exec(css)![0];
        const block = nested.reduceRight(
          (inner, prelude) => `${prelude}{${inner}}`,
          css.slice(namespaces.length),
        );
        const rewritten = await styleSheet(namespaces + block, source, query, base);
        styles.push({
          css: rewritten
            .replaceAll(/\bepub\|type\b/g, "epub\\:type")
            .replaceAll(/<(?=\/style)/gi, "\\3c "),
          media: query,
        });
      }
    }

    async function attributes(
      node: XmlNode,
      order: ReadonlyMap<string, number>,
      { path: base, styles }: SourceDocument,
    ) {
      const rawAttrs = node.attrs;
      const references: EpubReference[] = [];
      let props = "";
      for (const key of commonAttrs) {
        const value = rawAttrs[key];
        if (value !== undefined && key !== "id")
          props += attr(key, idLists.has(key) ? safeIds(value) : value);
      }
      if (!rawAttrs.lang) props += attr("lang", rawAttrs["xml:lang"]);
      const inline = await rewriteDeclarations(rawAttrs.style ?? "", {
        total: styles.index.total,
        resolve: (href, uses) => cssAsset(href, base, uses),
      });
      for (const reference of inline.references) references.push({ ...reference, styled: true });
      const element = styles.elements.get(node);
      for (const found of element ? styles.index.references(element) : []) {
        const { name } = found;
        const same = (names: ReadonlySet<string>) =>
          names.has(name) || (name.startsWith("marker") && names.has("marker"));
        if (found.important ? same(inline.important) : same(inline.names)) continue;
        // An important rule wins over the element's own style.
        const own = references.findIndex((reference) => reference.name === name);
        if (own >= 0) references.splice(own, 1);
        references.push({ ...found, styled: true });
      }
      const keys = Object.keys(rawAttrs)
        .filter((key) => !commonAttrSet.has(key) && order.has(key))
        .sort((a, b) => order.get(a)! - order.get(b)!);
      for (const key of keys) {
        let value =
          key === "type" && tagName(node) === "source"
            ? rawAttrs.type?.replace(/^[^;]+/, (mime) => {
                const name = mime.trim().toLowerCase();
                return Object.hasOwn(legacyMedia, name) ? legacyMedia[name]! : mime;
              })
            : rawAttrs[key];
        if (value === undefined) continue;
        if (order === svgAttrOrder && (isDrawingProperty(key) || /[\\(]/.test(value))) {
          const read = readPresentation(key, value);
          if (read.id !== undefined && !references.some(({ name }) => name === key))
            references.push({ name: key, id: read.id, styled: false });
          if (read.text === undefined) continue;
        }
        if (idLists.has(key)) value = safeIds(value);
        props += attr(key, value);
      }
      return {
        id: rawAttrs.id === undefined ? undefined : safeId(rawAttrs.id),
        props,
        style: escape(inline.css),
        references,
      };
    }

    async function render(
      node: XmlNode,
      source: SourceDocument,
      into: EpubNode[],
      mode?: "svg" | "math",
    ): Promise<void> {
      const base = source.path;
      if (node.name === "#text") {
        into.push(bounded(escape(node.text)));
        return;
      }
      const tag = tagName(node);
      if (omitted.has(tag)) return;
      const namespace = tag === "svg" ? "svg" : tag === "math" ? "math" : mode;
      if (namespace === undefined && node.name === "epub:switch") {
        for (const child of switchBranch(node)?.children ?? [])
          await render(child, source, into, namespace);
        return;
      }
      const formTag = namespace === undefined && formTags.has(tag);
      if (tag === "object" && namespace === undefined) {
        const data = (node.attrs.data ?? "").trim();
        const embedded = /^data:/i.test(data);
        const target = embedded ? null : localPath(archive, base, node.attrs.data ?? "");
        const type = normalizeImageMime(node.attrs.type?.trim().toLowerCase());
        const ext = target ? extension(target) : "";
        const imageType = !type || imageTypes.has(type);
        const imageObject =
          target &&
          imageType &&
          (ext === "svg" || Object.hasOwn(images, ext) || imageTypes.has(media.get(target) ?? ""));
        const src =
          embedded && imageType
            ? embeddedAsset(data, "raster")
            : imageObject
              ? await resource(target)
              : "";
        if (src) {
          // Images use the sanitized image path. Other objects keep their authored fallback.
          const found = await attributes(node, htmlAttrOrder, source);
          const alt =
            node.attrs.alt === undefined ? attr("alt", shortTitle(labelText(node)) ?? "") : "";
          const address = attr("src", src + (embedded ? "" : urlFragment(data)));
          into.push(
            element({
              ...found,
              tag: "img",
              props: found.props + alt + address,
              image: (target && svgWeights.get(target)) || 0,
            }),
          );
          return;
        }
      }
      const allowed =
        namespace === "svg"
          ? svgTags.has(tag)
          : namespace === "math"
            ? mathTags.has(tag)
            : formTag || htmlTags.has(tag) || voidTags.has(tag);
      if (!allowed) {
        for (const child of node.children) await render(child, source, into, namespace);
        return;
      }
      const found = await attributes(
        node,
        namespace === "svg"
          ? svgAttrOrder
          : namespace === "math"
            ? mathAttrOrder
            : formTag
              ? formAttrOrder
              : htmlAttrOrder,
        source,
      );
      const { references } = found;
      let { props } = found;
      let image = 0;
      const imageAt = async (href: string) => {
        const target = localPath(archive, base, href);
        const url = await resource(target);
        if (url && target) image += svgWeights.get(target) ?? 0;
        return url;
      };
      if (formTag && staticControls.has(tag) && node.attrs.disabled === undefined)
        props += " disabled";
      if (tag === "svg")
        props +=
          ' xmlns="http://www.w3.org/2000/svg"' +
          (svgDepth ? ' xmlns:epub="http://www.idpf.org/2007/ops"' : "");
      // Inkscape preserves spaces on each text element rather than on the drawing.
      if (namespace === "svg") props += attr("xml:space", node.attrs["xml:space"]);
      if (tag === "math") props += ' xmlns="http://www.w3.org/1998/Math/MathML"';
      if (tag === "table" && node.children.some((child) => tagName(child) === "tr"))
        props += ' data-epub-direct-rows=""';
      if (tag === "tbody") props += ' data-epub-authored=""';
      const imageControl = formTag && tag === "input" && node.attrs.type?.toLowerCase() === "image";
      const svgImage = namespace === "svg" && tag === "image";
      if (tag === "img" || imageControl || svgImage) {
        const authored = node.attrs.src ?? node.attrs.href ?? node.attrs["xlink:href"] ?? "";
        const address = authored.trim();
        const embedded = /^data:/i.test(address);
        const src = inlined(embedded ? embeddedAsset(address, "raster") : await imageAt(authored));
        if (!src && !imageControl) {
          if (tag === "img") into.push(bounded(escape(node.attrs.alt ?? "")));
          return;
        }
        const fragment = embedded ? "" : urlFragment(address);
        if (src) props += attr(svgImage ? "href" : "src", src + fragment);
      }
      if (
        namespace === "svg" &&
        ["use", "textPath", "linearGradient", "radialGradient", "pattern"].includes(tag)
      ) {
        const href = node.attrs.href ?? node.attrs["xlink:href"];
        if (href?.trim().startsWith("#"))
          references.push({ name: "href", id: referenceId(href), styled: false });
      }
      if (namespace === undefined && (tag === "video" || tag === "audio" || tag === "source")) {
        const href = (node.attrs.src ?? "").trim();
        const embedded = /^data:/i.test(href);
        const src = embedded
          ? embeddedAsset(href, "media")
          : await resource(localPath(archive, base, node.attrs.src ?? ""));
        if (tag === "source" && !src) return;
        if (src) props += attr("src", src + mediaFragment(href));
        if (tag !== "source") props += " controls" + attr("preload", node.attrs.preload);
        if (tag !== "source" && node.attrs.loop !== undefined) props += " loop";
        if (tag !== "source" && node.attrs.muted !== undefined) props += " muted";
        if (tag === "video") {
          props += " playsinline";
          const posterHref = (node.attrs.poster ?? "").trim();
          const posterEmbedded = /^data:/i.test(posterHref);
          const poster = posterEmbedded
            ? embeddedAsset(posterHref, "raster")
            : await imageAt(node.attrs.poster ?? "");
          if (poster)
            props += attr("poster", poster + (posterEmbedded ? "" : urlFragment(posterHref)));
        }
      }
      if (namespace === undefined && tag === "track") {
        const src = await captions(localPath(archive, base, node.attrs.src ?? ""));
        if (!src) return;
        props += attr("src", src);
        for (const key of ["kind", "srclang", "label"]) props += attr(key, node.attrs[key]);
        if (node.attrs.default !== undefined) props += " default";
      }
      if (tag === "a") {
        // Only links may keep a name. On an image or a form it would replace a member of the document.
        if (namespace === undefined) props += attr("name", node.attrs.name);
        const href = node.attrs.href ?? node.attrs["xlink:href"];
        const target = href && linkBase && base === path ? parseUrl(href, linkBase)?.href : href;
        const location = target
          ? resolve(base, target, base === path ? index : undefined)
          : undefined;
        const external = target && !location ? externalUrl(target) : undefined;
        if (location)
          props +=
            ' href="#"' +
            attr("data-epub-index", String(location.index)) +
            attr("data-epub-anchor", location.anchor);
        else if (external) props += ' href="#"' + attr("data-epub-external", external);
        else if (href && (/^ftp:\/\//i.test(href) || !/^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(href)))
          props += ' href="#" aria-disabled="true" tabindex="-1"';
      }
      const children: EpubNode[] = [];
      // SVG titles hold HTML when a page is parsed, so only their text is kept.
      if (namespace === "svg" && (tag === "title" || tag === "desc"))
        children.push(bounded(escape(text(node))));
      else if (namespace !== undefined || !voidTags.has(tag))
        for (const child of node.children) await render(child, source, children, namespace);
      into.push(
        element({
          ...found,
          tag: namespace === undefined && tag === "form" ? "div" : tag,
          namespace,
          props,
          image,
          points:
            namespace === "svg"
              ? (tag === "line" ? 2 : 0) +
                pathParts(node.attrs.d ?? "") +
                pathParts(node.attrs.points ?? "")
              : 0,
          weight:
            1 +
            Math.floor(((node.attrs.d?.length ?? 0) + (node.attrs.points?.length ?? 0)) / 64) +
            node.children.reduce((sum, child) => sum + Math.floor(child.text.length / 16), 0),
          children,
        }),
      );
    }

    function element(
      input: Pick<EpubElement, "tag" | "id" | "props" | "style" | "references"> &
        Partial<EpubElement>,
    ): EpubElement {
      bounded(`<${input.tag}${input.props}${input.style}></${input.tag}>`);
      return { namespace: undefined, weight: 1, points: 0, image: 0, children: [], ...input };
    }

    function finish(nodes: EpubNode[], reserved: readonly (string | undefined)[] = []) {
      holdUnstable(nodes);
      addCopies(limitCopies(nodes, copiesLeft, reserved).added);
      return printMarkup(nodes);
    }
    async function rootAttributes(node: XmlNode, source: SourceDocument) {
      const { id, props, style } = await attributes(node, emptyAttrOrder, source);
      return { id, text: bounded(attr("id", id).concat(props, style && ` style="${style}"`)) };
    }

    async function renderPage(): Promise<EpubPage> {
      if (!xhtmlTypes.has(mime) && mime !== "image/svg+xml") {
        const data = await resource(path);
        if (!data) throw new PreviewError({ code: "epub-no-chapters" });
        return { html: `<img src="${data}" alt="">`, imagePage: true, fixed: imagePageSize };
      }
      const root = parseXml(await readXmlText(archive, path));
      const source = { path, styles: indexStyles(root) };
      if (mime === "image/svg+xml") {
        const svg = root.children.find((node) => tagName(node) === "svg");
        if (!svg) throw new PreviewError({ code: "xml-invalid" });
        for (const instruction of root.children) {
          if (instruction.name !== "?xml-stylesheet") continue;
          const target = localPath(archive, path, instruction.attrs.href ?? "");
          if (target)
            await addStyle(
              source,
              await archive.file(target)!.async("string"),
              target,
              instruction.attrs.media,
            );
        }
        for (const node of find(svg, "svg:style"))
          await addStyle(source, text(node), path, node.attrs.media);
        const label = find(svg, "svg:title")[0];
        const size = svgViewport(svg);
        const nodes: EpubNode[] = [];
        await render(svg, source, nodes);
        return {
          html: finish(nodes),
          title: label && shortTitle(text(label)),
          styles,
          fixed: size,
          imagePage: true,
        };
      }
      const html = find(root, "html")[0];
      const head = html?.children.find((node) => node.name === "head");
      const body = html?.children.find((node) => node.name === "body");
      if (head) {
        const base = head.children.find(
          (node) => node.name === "base" && node.attrs.href !== undefined,
        )?.attrs.href;
        const url = base ? parseUrl(base) : null;
        if (url?.protocol === "http:" || url?.protocol === "https:") linkBase = url.href;
        for (const node of head.children) {
          const rel = node.attrs.rel?.toLowerCase().split(/\s+/) ?? [];
          if (node.name === "link" && rel.includes("stylesheet") && !rel.includes("alternate")) {
            const target = localPath(archive, path, node.attrs.href ?? "");
            if (target)
              await addStyle(
                source,
                await archive.file(target)!.async("string"),
                target,
                node.attrs.media,
              );
          } else if (node.name === "style")
            await addStyle(source, text(node), path, node.attrs.media);
        }
      }
      // XHTML producers also place styles in the body. Keep the cascade in source order.
      if (body)
        for (const node of find(body, "style"))
          await addStyle(source, text(node), path, node.attrs.media);
      const title = [...(head ? find(head, "title") : []), ...find(body ?? root, "h1")]
        .map((heading) => shortTitle(navLabelText(heading)))
        .find(Boolean);
      const content = body ?? html ?? root;
      const nodes: EpubNode[] = [];
      for (const node of content.children) await render(node, source, nodes);
      const htmlRoot = html && (await rootAttributes(html, source));
      const bodyRoot = body && (await rootAttributes(body, source));
      const cover = path === coverPath || body?.attrs["epub:type"]?.split(/\s+/).includes("cover");
      const coverSvg = cover && body && find(body, "svg:svg")[0];
      const authoredSize = fixed ? viewport(root) : undefined;
      const imageSize = !authoredSize && coverSvg ? svgViewport(coverSvg) : undefined;
      return {
        html: finish(nodes, [htmlRoot?.id, bodyRoot?.id]),
        title,
        styles,
        htmlAttrs: htmlRoot?.text,
        bodyAttrs: bodyRoot?.text,
        fixed: authoredSize ?? imageSize,
      };
    }
    try {
      const page = await renderPage();
      const cues = await narration();
      return { ...page, ...(cues.length ? { narration: cues } : {}), files, assets };
    } catch (cause) {
      for (const url of assets) URL.revokeObjectURL(url);
      throw cause;
    }
  }

  const first = chapters.findIndex((chapter) => chapter.linear);
  return {
    first: Math.max(0, first),
    rtl: spine?.attrs["page-progression-direction"] === "rtl",
    chapters: chapters.map((chapter, index) => ({
      title: chapterTitles[index],
      linear: chapter.linear,
    })),
    contents: [...contents.values()],
    page,
  };
}
