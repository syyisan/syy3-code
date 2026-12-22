import { pipe } from "effect/Function";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { decodeHTMLAttribute, decodeHTMLStrict as decodeEntities } from "entities";
import type JSZip from "jszip";
import {
  notebookOutputGroups,
  notebookPlainText,
  notebookStreamText,
} from "@t3tools/shared/notebookOutput";
import { rtfSymbolField } from "@t3tools/shared/rtf";
import { rtfDropDownChoices } from "@t3tools/shared/rtfFormField";

import { type OfficeWorkerResult, type NotebookCell } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";
import { isSignedNumberDisplay } from "./office/sheet-cells";

const TABLE_PREVIEW_MAX_ROWS = 500;
const TABLE_PREVIEW_MAX_COLUMNS = 50;

// `text` and `attrs` hold decoded values: escaped text is decoded once, CDATA stays literal.
type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };
type OrderedXml = { [key: string]: OrderedXml[] | Record<string, string> | string };
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const namespacePrefixes: Record<string, string> = {
  "urn:oasis:names:tc:opendocument:xmlns:office:1.0": "office",
  "urn:oasis:names:tc:opendocument:xmlns:table:1.0": "table",
  "urn:oasis:names:tc:opendocument:xmlns:style:1.0": "style",
  "urn:oasis:names:tc:opendocument:xmlns:text:1.0": "text",
  "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0": "draw",
  "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0": "svg",
  "urn:oasis:names:tc:opendocument:xmlns:presentation:1.0": "presentation",
  "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0": "fo",
  "http://www.w3.org/1999/xlink": "xlink",
  "http://www.w3.org/1999/xhtml": "",
  "http://www.idpf.org/2007/opf": "",
  "urn:oasis:names:tc:opendocument:xmlns:container": "",
};
function parseXml(source: string): XmlNode {
  // EPUB XHTML commonly declares an external DTD: discard it without resolving it. Any other
  // declaration is rejected; CDATA, comments and processing instructions pass through untouched.
  let declares = false;
  source = source.replaceAll(
    /<\?[\s\S]*?(?:\?>|$)|<!\[CDATA\[[\s\S]*?(?:]]>|$)|<!--[\s\S]*?(?:-->|$)|(<!DOCTYPE\s+[^<>[\]]*>)|(<!\s*(?:DOCTYPE|ENTITY))/gi,
    (markup, externalDoctype?: string, declaration?: string) => {
      if (declaration) declares = true;
      return externalDoctype ? " " : markup;
    },
  );
  if (source.length > 8 * 1024 * 1024 || declares || XMLValidator.validate(source) !== true)
    throw new PreviewError({ code: "xml-invalid" });
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    processEntities: false,
    trimValues: false,
    parseTagValue: false,
    cdataPropName: "#cdata",
  });
  const ordered = parser.parse(source) as OrderedXml[];
  let count = 0;
  function convert(
    items: OrderedXml[],
    depth: number,
    inherited: Record<string, string>,
  ): XmlNode[] {
    if (depth > 100) throw new PreviewError({ code: "xml-too-deep" });
    return items.map((item) => {
      if (++count > 100_000) throw new PreviewError({ code: "xml-too-much-content" });
      const name = Object.keys(item).find((key) => key !== ":@") ?? "#text";
      const value = item[name];
      if (name === "#cdata") {
        const literal = Array.isArray(value)
          ? value.map((part) => part["#text"] ?? "").join("")
          : "";
        return { name: "#text", attrs: {}, children: [], text: literal };
      }
      const attrs = Object.fromEntries(
        Object.entries((item[":@"] ?? {}) as Record<string, string>).map(([key, value]) => {
          // fast-xml-parser accepts raw '<' in element attributes, which can mask declarations
          // above. Processing instructions end at their first '?>', so their data may hold '<'.
          if (!name.startsWith("?") && value.includes("<"))
            throw new PreviewError({ code: "xml-invalid" });
          return [key, decodeEntities(value)];
        }),
      );
      const namespaces = Object.create(inherited) as Record<string, string>;
      for (const [key, value] of Object.entries(attrs)) {
        if (key === "xmlns") namespaces[""] = value;
        else if (key.startsWith("xmlns:")) namespaces[key.slice(6)] = value;
      }
      const expanded = (name: string, attribute = false) => {
        if (name.startsWith("#")) return name;
        const colon = name.indexOf(":");
        if (colon < 0 && attribute) return name;
        const uri = namespaces[colon < 0 ? "" : name.slice(0, colon)];
        if (!uri) return name;
        const prefix = Object.hasOwn(namespacePrefixes, uri) ? namespacePrefixes[uri] : undefined;
        const local = name.slice(colon + 1);
        return prefix === undefined
          ? "{" + uri + "}" + local
          : prefix
            ? prefix + ":" + local
            : local;
      };
      return {
        name: expanded(name),
        attrs: Object.fromEntries(
          Object.entries(attrs).map(([key, value]) => [expanded(key, true), value]),
        ),
        children: Array.isArray(value) ? convert(value, depth + 1, namespaces) : [],
        text: typeof value === "string" ? decodeEntities(value) : "",
      };
    });
  }
  return {
    name: "root",
    attrs: {},
    children: convert(ordered, 0, Object.create(null) as Record<string, string>),
    text: "",
  };
}
function find(node: XmlNode, name: string, skip?: string): XmlNode[] {
  return node.children.flatMap((child) =>
    child.name === skip
      ? []
      : child.name === name || (!name.includes(":") && child.name.endsWith(`:${name}`))
        ? [child]
        : find(child, name, skip),
  );
}
function text(node: XmlNode): string {
  if (node.name === "office:annotation" || node.name === "text:script") return "";
  if (node.name === "text:s") return " ".repeat(repeat(node.attrs["text:c"], 100));
  if (node.name === "text:tab") return "\t";
  if (node.name === "text:line-break") return "\n";
  return node.name === "#text" ? node.text : node.children.map(text).join("");
}
// The digits of a raised or lowered number, such as the 2 of m² or the 2+ of Ca²⁺; undefined for other text.
function scriptNumber(script: "sup" | "sub", value: string): string | undefined {
  if (!/^\s*[\d+−-][\d+−\s-]*$/u.test(value)) return undefined;
  const glyphs = script === "sup" ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻" : "₀₁₂₃₄₅₆₇₈₉₊₋";
  return value.replace(
    /\S/gu,
    (char) => glyphs[/\d/u.test(char) ? Number(char) : char === "+" ? 10 : 11]!,
  );
}
type OdsScript = "sup" | "sub" | null;
// OpenDocument writes raised and lowered text as "super", "sub" or a signed percentage; "0%" is the baseline.
function odfScript(position: string): OdsScript {
  if (position.startsWith("super")) return "sup";
  if (position.startsWith("sub")) return "sub";
  const shift = Number.parseFloat(position) || 0;
  return shift > 0 ? "sup" : shift < 0 ? "sub" : null;
}
// Calc saves raised and lowered text as spans with an automatic style.
function odsScripts(root: XmlNode): Map<string, OdsScript> {
  const scripts = new Map<string, OdsScript>();
  for (const style of find(root, "style:style", "office:body")) {
    const position = find(style, "style:text-properties")[0]?.attrs["style:text-position"]?.trim();
    const name = style.attrs["style:name"];
    if (!name || position === undefined || style.attrs["style:family"] !== "text") continue;
    scripts.set(name, odfScript(position));
  }
  return scripts;
}
// A nested span's own position, the baseline included, overrides its parent's.
function withScriptNumbers(
  node: XmlNode,
  scripts: ReadonlyMap<string, OdsScript>,
  script: OdsScript = null,
): XmlNode {
  if (node.name === "#text") {
    const value = script && scriptNumber(script, node.text);
    return value ? { ...node, text: value } : node;
  }
  const own =
    node.name === "text:span" ? scripts.get(node.attrs["text:style-name"] ?? "") : undefined;
  return {
    ...node,
    children: node.children.map((child) =>
      withScriptNumbers(child, scripts, own === undefined ? script : own),
    ),
  };
}
function archivePath(base: string, href: string): string | null {
  if (/^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(href)) return null;
  const parts = base.split("/").slice(0, -1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split(/[?#]/, 1)[0] ?? "");
  } catch {
    return null;
  }
  for (const part of decoded.split("/")) {
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/");
}
function imageFits(bytes: Uint8Array) {
  const size = readImageDimensions(bytes.subarray(0, IMAGE_DIMENSIONS_HEADER_BYTES));
  return size !== null && size.width <= 16_777_216 / size.height;
}
function base64ImageFits(base64: string) {
  return (
    /^[a-z\d+/]*={0,2}$/i.test(base64) &&
    base64.length % 4 !== 1 &&
    (!base64.endsWith("=") || base64.length % 4 === 0) &&
    imageFits(
      Uint8Array.from(
        atob(base64.slice(0, 4 * Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3))),
        (char) => char.charCodeAt(0),
      ),
    )
  );
}
function htmlImagesFit(html: string) {
  // HTML attribute entities can obscure a data URL until the client parses it.
  for (const match of decodeHTMLAttribute(html).matchAll(
    /data:image\/(?:png|jpeg|gif|webp);base64,([a-z\d+/]*={0,2})/gi,
  ))
    if (!base64ImageFits(match[1]!)) return false;
  return true;
}
async function imageData(archive: JSZip, path: string | null): Promise<string> {
  if (!path) return "";
  const mime = (
    { png: "png", jpg: "jpeg", jpeg: "jpeg", gif: "gif", webp: "webp" } as Record<string, string>
  )[path.split(".").at(-1)?.toLowerCase() ?? ""];
  const entry = archive.file(path);
  if (!mime || !entry) return "";
  const bytes = await entry.async("uint8array");
  if (bytes.length > 4 * 1024 * 1024 || !imageFits(bytes)) return "";
  reserveMarkup(4 * Math.ceil(bytes.length / 3) + 100);
  return `data:image/${mime};base64,${await entry.async("base64")}`;
}
let markupBytes = 0;
// Impress marks a layer hidden on screen once in styles.xml; its objects only name the layer.
let odfHiddenLayers = new Set<string>();
function reserveMarkup(size: number) {
  markupBytes += size;
  if (markupBytes > 16 * 1024 * 1024) throw new PreviewError({ code: "rendered-too-large" });
}
function boundedMarkup(value: string): string {
  reserveMarkup(value.length);
  return value;
}
const HTML_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "div",
  "span",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
  "code",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "caption",
  "figure",
  "figcaption",
  "br",
  "hr",
  "sub",
  "sup",
  "dl",
  "dt",
  "dd",
]);
async function epubHtml(node: XmlNode, archive: JSZip, base: string): Promise<string> {
  if (node.name === "#text") return pipe(text(node), escape, boundedMarkup);
  const tag =
    node.name
      .replace(/^\{[^}]*\}/, "")
      .split(":")
      .at(-1) ?? "";
  if (["head", "script", "style", "iframe", "object", "embed", "svg", "math", "form"].includes(tag))
    return "";
  if (tag === "br" || tag === "hr") return boundedMarkup(`<${tag}>`);
  if (tag === "img") {
    const src = await imageData(archive, archivePath(base, node.attrs.src ?? ""));
    return src ? `<img src="${src}" alt="${boundedMarkup(escape(node.attrs.alt ?? ""))}">` : "";
  }
  let children = "";
  for (const child of node.children) children += await epubHtml(child, archive, base);
  if (!HTML_TAGS.has(tag)) return children;
  const spans =
    tag === "td" || tag === "th"
      ? ["colspan", "rowspan"]
          .map((name) =>
            /^\d{1,4}$/.test(node.attrs[name] ?? "") ? ` ${name}="${node.attrs[name]}"` : "",
          )
          .join("")
      : "";
  reserveMarkup(tag.length * 2 + spans.length + 5);
  return `<${tag}${spans}>${children}</${tag}>`;
}
type OdfFormat = {
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly strike?: boolean | undefined;
  readonly script?: OdsScript | undefined;
};
type OdfStyles = {
  /** What a text or paragraph style sets, its parents included; undefined where it sets nothing. */
  readonly format: (family: "text" | "paragraph", name: string | undefined) => OdfFormat;
  /** The checkbox that a list style draws as its bullet on this level. */
  readonly checkbox: (listStyle: string, level: number) => string | undefined;
};
// Real documents nest a few styles; the cap keeps a crafted chain from being walked for every style.
const ODF_STYLE_MAX_PARENTS = 100;
// `common` holds the named styles of styles.xml. A style's parent is always a named one, so an
// automatic style of content.xml can share its parent's name.
function odfStyles(content: XmlNode, common: XmlNode | null): OdfStyles {
  const named = new Map<string, XmlNode>();
  const automatic = new Map<string, XmlNode>();
  const lists = new Map<string, XmlNode>();
  const collect = (part: XmlNode, styles: Map<string, XmlNode>) => {
    for (const style of find(part, "style:style", "office:body"))
      if (style.attrs["style:name"])
        styles.set(`${style.attrs["style:family"]}\n${style.attrs["style:name"]}`, style);
    for (const list of find(part, "text:list-style", "office:body"))
      if (list.attrs["style:name"]) lists.set(list.attrs["style:name"], list);
  };
  if (common) for (const part of find(common, "office:styles")) collect(part, named);
  collect(content, automatic);

  const formats = new Map<string, OdfFormat>();
  const read = (family: string, key: string): OdfFormat => {
    const found: Record<string, string> = {};
    let style = automatic.get(key) ?? named.get(key);
    for (let depth = 0; style && depth < ODF_STYLE_MAX_PARENTS; depth++) {
      const properties = style.children.find((child) => child.name === "style:text-properties");
      for (const [name, value] of Object.entries(properties?.attrs ?? {}))
        found[name] ??= value.trim();
      style = named.get(`${family}\n${style.attrs["style:parent-style-name"] ?? ""}`);
    }
    const flag = (value: string | undefined, off: string) => (value ? value !== off : undefined);
    const weight = found["fo:font-weight"];
    const position = found["style:text-position"];
    return {
      bold: weight ? /^(?:bold|[6-9]00)$/.test(weight) : undefined,
      italic: flag(found["fo:font-style"], "normal"),
      underline: flag(found["style:text-underline-style"], "none"),
      strike: flag(found["style:text-line-through-style"], "none"),
      script: position ? odfScript(position) : undefined,
    };
  };
  return {
    format: (family, name) => {
      if (!name) return {};
      const key = `${family}\n${name}`;
      let format = formats.get(key);
      if (!format) formats.set(key, (format = read(family, key)));
      return format;
    },
    checkbox: (listStyle, level) => {
      const bullet = lists
        .get(listStyle)
        ?.children.find(
          (entry) =>
            entry.name === "text:list-level-style-bullet" &&
            entry.attrs["text:level"] === String(level),
        )?.attrs["text:bullet-char"];
      return bullet && /^[\u2610-\u2612]$/.test(bullet) ? bullet : undefined;
    },
  };
}
// What the text around a node passes down to it.
type OdfContext = {
  readonly styles: OdfStyles;
  readonly imageAlt: string;
  readonly inRepeatedRow: boolean;
  readonly format: OdfFormat;
  readonly heading: boolean;
  readonly list: { readonly style: string; readonly level: number };
};
const NO_LIST = { style: "", level: 0 };
const isOdfParagraph = (node: XmlNode) => node.name === "text:p" || node.name === "text:h";
function odfContext(node: XmlNode, context: OdfContext): OdfContext {
  const { styles } = context;
  const list =
    node.name === "text:list"
      ? {
          style: node.attrs["text:style-name"] || context.list.style,
          level: context.list.level + 1,
        }
      : node.name === "text:list-item" || node.name === "text:list-header"
        ? context.list
        : // A list in a table cell, frame or note starts again at level 1.
          NO_LIST;
  let { format, heading } = context;
  if (isOdfParagraph(node) || node.name === "text:span") {
    const own = styles.format(
      node.name === "text:span" ? "text" : "paragraph",
      node.attrs["text:style-name"],
    );
    format = {
      bold: own.bold ?? format.bold,
      italic: own.italic ?? format.italic,
      underline: own.underline ?? format.underline,
      strike: own.strike ?? format.strike,
      script: own.script === undefined ? format.script : own.script,
    };
    if (node.name !== "text:span") heading = node.name === "text:h";
  } else if (node.name.startsWith("draw:") || node.name === "text:note-body") {
    // Text in a frame or note is not formatted like the text it is anchored in.
    format = {};
    heading = false;
  }
  return { ...context, format, heading, list };
}
// Marks go around each piece of text, not around the span that sets them: an element cannot turn
// off the underline or raised position of the one it is in, and a nested style can.
function odfMarked(html: string, { format, heading }: OdfContext): string {
  if (!html) return "";
  let marked = html;
  if (format.strike) marked = `<s>${marked}</s>`;
  if (format.underline) marked = `<u>${marked}</u>`;
  if (format.script) marked = `<${format.script}>${marked}</${format.script}>`;
  if (format.italic) marked = `<em>${marked}</em>`;
  // Headings are bold already, and <strong> would make them heavier.
  if (heading)
    return format.bold === false ? `<span data-odf-normal-weight>${marked}</span>` : marked;
  return format.bold ? `<strong>${marked}</strong>` : marked;
}
async function odfHtml(node: XmlNode, archive: JSZip, context: OdfContext): Promise<string> {
  const { imageAlt, inRepeatedRow } = context;
  if (node.name === "#text") return boundedMarkup(odfMarked(escape(text(node)), context));
  if (node.name === "text:s" || node.name === "text:tab")
    return boundedMarkup(
      odfMarked(
        `<span data-odf-whitespace>${node.name === "text:tab" ? "&#9;" : " ".repeat(repeat(node.attrs["text:c"], 100))}</span>`,
        context,
      ),
    );
  if (node.name === "text:line-break") return boundedMarkup("<br>");
  if (node.name === "draw:image") {
    const src = await imageData(
      archive,
      archivePath("content.xml", node.attrs["xlink:href"] ?? ""),
    );
    return src ? `<img src="${src}" alt="${boundedMarkup(escape(imageAlt))}">` : "";
  }
  if (
    [
      "office:annotation",
      // Impress saves slide comments in its own namespace and shows them only as markers.
      "{http://openoffice.org/2009/office}annotation",
      "presentation:notes",
      "svg:title",
      "svg:desc",
      "text:tracked-changes",
      "office:scripts",
      "text:script",
      "draw:object",
      "draw:object-ole",
      "text:table-of-content-source",
      "text:illustration-index-source",
      "text:table-index-source",
      "text:object-index-source",
      "text:user-index-source",
      "text:alphabetical-index-source",
      "text:bibliography-source",
      "table:covered-table-cell",
    ].includes(node.name) ||
    odfHiddenLayers.has(node.attrs["draw:layer"] ?? "")
  )
    return "";
  const childImageAlt =
    node.name === "draw:frame"
      ? ["svg:title", "svg:desc"]
          .map((name) => node.children.find((child) => child.name === name))
          .map((child) => (child ? text(child).trim() : ""))
          .filter(Boolean)
          .join(" ")
      : "";
  let children = "";
  const repeatedRow =
    node.name === "table:table-row"
      ? Number(node.attrs["table:number-rows-repeated"]) > 1
      : inRepeatedRow;
  const childContext = {
    ...odfContext(node, context),
    imageAlt: childImageAlt,
    inRepeatedRow: repeatedRow,
  };
  for (const child of node.children) children += await odfHtml(child, archive, childContext);
  const tags: Record<string, string> = {
    "text:p": "p",
    "text:h": "h2",
    "text:span": "span",
    "text:list": "ul",
    "text:list-item": "li",
    "table:table": "table",
    "table:table-row": "tr",
    "table:table-cell": "td",
  };
  const tag = tags[node.name];
  if (!tag) return children;
  const count =
    tag === "tr"
      ? repeat(node.attrs["table:number-rows-repeated"], TABLE_PREVIEW_MAX_ROWS)
      : tag === "td"
        ? repeat(node.attrs["table:number-columns-repeated"], TABLE_PREVIEW_MAX_COLUMNS)
        : 1;
  let attributes = "";
  // An item that only holds a nested list has no line of its own to tick.
  if (tag === "li" && node.children.some(isOdfParagraph)) {
    const { style, level } = context.list;
    const checkbox = context.styles.checkbox(node.attrs["text:style-override"] || style, level);
    if (checkbox) attributes += ` data-odf-bullet="${checkbox}"`;
  }
  // Spans on repeated cells or rows would multiply past the preview's table limits.
  if (tag === "td" && count === 1)
    for (const [name, attr, max] of [
      ["colspan", "table:number-columns-spanned", TABLE_PREVIEW_MAX_COLUMNS],
      ["rowspan", "table:number-rows-spanned", repeatedRow ? 1 : TABLE_PREVIEW_MAX_ROWS],
    ] as const) {
      const span = Number(node.attrs[attr]);
      if (max > 1 && Number.isSafeInteger(span) && span > 1)
        attributes += ` ${name}="${Math.min(span, max)}"`;
    }
  const markup = `<${tag}${attributes}>${children}</${tag}>`;
  reserveMarkup(count * markup.length - children.length);
  return markup.repeat(count);
}
function repeat(value: string | undefined, max: number) {
  const count = Number(value ?? 1);
  if (!Number.isSafeInteger(count) || count < 1)
    throw new PreviewError({ code: "repeated-content-invalid" });
  return Math.min(count, max);
}
// It decides only formatting, checkboxes and hidden objects, so a bad part must not fail the preview.
async function readNamedStyles(archive: JSZip): Promise<XmlNode | null> {
  const source = await archive.file("styles.xml")?.async("string");
  if (!source) return null;
  try {
    return parseXml(source);
  } catch (cause) {
    if (!isPreviewError(cause) && !(cause instanceof RangeError)) throw cause;
    return null;
  }
}
function hiddenLayers(styles: XmlNode): Set<string> {
  const hidden = new Set<string>();
  for (const layer of find(styles, "draw:layer"))
    if (
      layer.attrs["draw:name"] &&
      ["none", "printer"].includes(layer.attrs["draw:display"]?.trim() ?? "")
    )
      hidden.add(layer.attrs["draw:name"]);
  return hidden;
}

export type ParsedOdsWorkbook = {
  readonly type: "ods";
  readonly sheets: (Extract<OfficeWorkerResult, { type: "ods" }>["sheets"][number] & {
    /** Visible row and column offsets of signed numeric values. */
    readonly signedNumberColumns: Partial<Record<number, number[]>>;
  })[];
};

export async function openDocument(
  archive: JSZip,
  kind: "odt" | "ods" | "odp",
): Promise<Extract<OfficeWorkerResult, { type: "document" }> | ParsedOdsWorkbook> {
  markupBytes = 0;
  const source = await archive.file("content.xml")?.async("string");
  if (!source) throw new PreviewError({ code: "odf-no-content" });
  const root = parseXml(source);
  if (kind === "ods") {
    const tables = find(root, "table:table");
    if (!tables.length || tables.length > 100) throw new PreviewError({ code: "ods-sheet-count" });
    const scripts = odsScripts(root);
    const cellText = (paragraph: XmlNode) =>
      text(scripts.size ? withScriptNumbers(paragraph, scripts) : paragraph);
    let cellBytes = 0;
    return {
      type: "ods",
      sheets: tables.map((table) => {
        const rows: string[][] = [];
        const signedNumberColumns: Record<number, number[]> = {};
        let truncated = false;
        let pendingEmptyRows = 0;
        for (const row of find(table, "table:table-row")) {
          const cells: string[] = [];
          const signedColumns: number[] = [];
          for (const cell of row.children.filter((child) =>
            ["table:table-cell", "table:covered-table-cell"].includes(child.name),
          )) {
            const value =
              cell.name === "table:covered-table-cell"
                ? ""
                : find(cell, "text:p", "office:annotation").map(cellText).join("\n") ||
                  cell.attrs["office:value"] ||
                  cell.attrs["office:date-value"] ||
                  cell.attrs["office:time-value"] ||
                  cell.attrs["office:boolean-value"] ||
                  cell.attrs["office:string-value"] ||
                  "";
            const count = repeat(
              cell.attrs["table:number-columns-repeated"],
              TABLE_PREVIEW_MAX_COLUMNS + 1,
            );
            const type = cell.attrs["office:value-type"];
            const signedNumber =
              (type === "float" || type === "percentage" || type === "currency") &&
              isSignedNumberDisplay(value);
            if (value && cells.length + count > TABLE_PREVIEW_MAX_COLUMNS) truncated = true;
            for (let i = 0; i < count && cells.length < TABLE_PREVIEW_MAX_COLUMNS; i++) {
              if (value.length > 10_000) throw new PreviewError({ code: "ods-cell-too-large" });
              if (signedNumber) signedColumns.push(cells.length);
              cells.push(value);
            }
          }
          while (cells.at(-1) === "") cells.pop();
          const count = repeat(row.attrs["table:number-rows-repeated"], TABLE_PREVIEW_MAX_ROWS + 1);
          if (!cells.length) {
            pendingEmptyRows = Math.min(TABLE_PREVIEW_MAX_ROWS + 1, pendingEmptyRows + count);
            continue;
          }
          while (pendingEmptyRows > 0 && rows.length < TABLE_PREVIEW_MAX_ROWS) {
            rows.push([]);
            pendingEmptyRows--;
          }
          pendingEmptyRows = 0;
          if (rows.length + count > TABLE_PREVIEW_MAX_ROWS) truncated = true;
          if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
          for (let i = 0; i < count && rows.length < TABLE_PREVIEW_MAX_ROWS; i++) {
            cellBytes += cells.reduce((size, cell) => size + cell.length, 0);
            if (cellBytes > 8 * 1024 * 1024) throw new PreviewError({ code: "ods-too-much-text" });
            if (signedColumns.length) signedNumberColumns[rows.length] = signedColumns;
            rows.push(cells);
          }
        }
        return {
          name: table.attrs["table:name"] || undefined,
          rows,
          signedNumberColumns,
          rowCount: rows.length,
          columns: rows.reduce((columns, row) => Math.max(columns, row.length), 1),
          truncated,
        };
      }),
    };
  }
  const pages = kind === "odp" ? find(root, "draw:page") : find(root, "office:text");
  if (!pages.length || pages.length > 500) throw new PreviewError({ code: "odf-page-count" });
  const namedStyles = await readNamedStyles(archive);
  odfHiddenLayers = kind === "odp" && namedStyles ? hiddenLayers(namedStyles) : new Set();
  const context: OdfContext = {
    styles: odfStyles(root, namedStyles),
    imageAlt: "",
    inRepeatedRow: false,
    format: {},
    heading: false,
    list: NO_LIST,
  };
  const rendered = [];
  for (const page of pages) {
    rendered.push({
      title: page.attrs["draw:name"] || undefined,
      html: await odfHtml(page, archive, context),
    });
  }
  return { type: "document", navigation: kind === "odp" ? "slide" : "page", pages: rendered };
}
export async function openEpub(
  archive: JSZip,
): Promise<Extract<OfficeWorkerResult, { type: "document" }>> {
  markupBytes = 0;
  const container = parseXml((await archive.file("META-INF/container.xml")?.async("string")) ?? "");
  const fullPath = find(container, "rootfile")[0]?.attrs["full-path"] ?? "";
  const rootfile = [archivePath("", fullPath), fullPath].find((path) => path && archive.file(path));
  if (!rootfile) throw new PreviewError({ code: "epub-no-package" });
  const packageRoot = parseXml(await archive.file(rootfile)!.async("string"));
  const manifest = new Map(find(packageRoot, "item").map((item) => [item.attrs.id, item]));
  const spine = find(packageRoot, "itemref");
  if (!spine.length || spine.length > 500) throw new PreviewError({ code: "epub-chapter-count" });
  const pages = [];
  for (const itemref of spine) {
    const item = manifest.get(itemref.attrs.idref);
    if (!item || item.attrs["media-type"] !== "application/xhtml+xml") continue;
    const path = archivePath(rootfile, item.attrs.href ?? "");
    const entry = path ? archive.file(path) : null;
    if (!entry || !path) continue;
    const chapter = parseXml(await entry.async("string"));
    pages.push({
      title:
        text(find(chapter, "title")[0] ?? find(chapter, "h1")[0] ?? chapter)
          .trim()
          .slice(0, 120) || undefined,
      html: await epubHtml(chapter, archive, path),
    });
  }
  if (!pages.length) throw new PreviewError({ code: "epub-no-chapters" });
  return { type: "document", navigation: "chapter", pages };
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function notebookText(value: unknown, limit = 256_000): string {
  const result =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.filter((part) => typeof part === "string").join("")
        : "";
  if (result.length > limit) throw new PreviewError({ code: "notebook-cell-too-large" });
  return result;
}
// IPython traceback frames carry ANSI SGR colors and may omit a final newline.
function tracebackLines(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const frames = value
    .filter((frame): frame is string => typeof frame === "string")
    .map(notebookPlainText);
  return frames.map((frame, index) =>
    index && !frames[index - 1]!.endsWith("\n") ? `\n${frame}` : frame,
  );
}
// parseXml caps an SVG's elements and refuses entity definitions. Whether it can be drawn is only
// known once the browser loads it.
function svgFits(svg: string) {
  if (!svg || new TextEncoder().encode(svg).length > 4 * 1024 * 1024) return false;
  try {
    parseXml(svg);
    return true;
  } catch {
    return false;
  }
}
function notebookOutputText(output: Record<string, unknown>, data: Record<string, unknown>) {
  const raw = notebookText(output.text ?? data["text/plain"] ?? tracebackLines(output.traceback));
  const text = output.output_type === "stream" ? notebookStreamText(raw) : notebookPlainText(raw);
  if (text.trim() || output.output_type !== "error") return text;
  return [output.ename, output.evalue]
    .filter((part) => typeof part === "string")
    .map((part) => notebookPlainText(notebookText(part)))
    .filter((part) => part.trim().length > 0)
    .join(": ");
}
export function openNotebook(bytes: ArrayBuffer): OfficeWorkerResult {
  if (bytes.byteLength > 8 * 1024 * 1024) throw new PreviewError({ code: "notebook-too-large" });
  const notebook = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 500)
    throw new PreviewError({ code: "notebook-unsupported" });
  const language = String(record(record(notebook.metadata).language_info).name ?? "text")
    .replaceAll(/[^a-z\d+#-]/gi, "")
    .slice(0, 40);
  const cells: NotebookCell[] = notebook.cells.map((value) => {
    const cell = record(value);
    // Count outputs as shown: consecutive stream records of one name join into one block.
    const outputs = Array.from(
      notebookOutputGroups(Array.isArray(cell.outputs) ? cell.outputs : [], notebookText),
    );
    if (outputs.length > 100) throw new PreviewError({ code: "notebook-too-many-outputs" });
    return {
      kind: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: notebookText(cell.source),
      outputs: outputs
        .map((group) => {
          if (group.kind === "stream")
            return { kind: "text" as const, text: notebookStreamText(group.text) };
          const output = record(group.output);
          const data = record(output.data);
          for (const mime of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
            if (data[mime]) {
              const base64 = notebookText(data[mime], 4 * 1024 * 1024).replaceAll(/\s/g, "");
              if (base64ImageFits(base64))
                return { kind: "image" as const, text: `data:${mime};base64,${base64}` };
            }
          }
          const html = notebookText(data["text/html"]);
          if (html.trim() && htmlImagesFit(html)) return { kind: "html" as const, text: html };
          // An <img> runs no scripts and loads no URLs, so a saved diagram can be drawn as it is.
          const svg = notebookText(data["image/svg+xml"], Infinity)
            .trim()
            .replaceAll(/\p{Cs}/gu, "\ufffd");
          const text = notebookOutputText(output, data);
          return svgFits(svg)
            ? {
                kind: "image" as const,
                text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
                fallback: text,
              }
            : { kind: "text" as const, text };
        })
        .filter((output) => output.text.trim().length > 0),
    };
  });
  return { type: "notebook", language, cells };
}

// Characters RTF writes as control symbols (`\~`) and control words (`\emspace`).
const RTF_CHARACTERS = new Map([
  ["~", "\u00a0"],
  ["_", "\u2011"],
  ["-", "\u00ad"],
  ["tab", "\t"],
  // Word's margin- and indent-relative position tabs.
  ["pmartabql", "\t"],
  ["pmartabqc", "\t"],
  ["pmartabqr", "\t"],
  ["pindtabql", "\t"],
  ["pindtabqc", "\t"],
  ["pindtabqr", "\t"],
  ["endash", "–"],
  // oxlint-disable-next-line t3code/no-em-dash-copy -- Preserve the RTF document's punctuation.
  ["emdash", "—"],
  ["bullet", "•"],
  ["lquote", "‘"],
  ["rquote", "’"],
  ["ldblquote", "“"],
  ["rdblquote", "”"],
  ["enspace", "\u2002"],
  ["emspace", "\u2003"],
  ["qmspace", "\u2005"],
  ["zwbo", "\u200b"],
  ["zwnj", "\u200c"],
  ["zwj", "\u200d"],
  ["ltrmark", "\u200e"],
  ["rtlmark", "\u200f"],
]);

const rtfCodePageLabel = (codePage: number) =>
  (
    {
      0: "windows-1252",
      866: "ibm866",
      65001: "utf-8",
      932: "shift_jis",
      936: "gbk",
      949: "euc-kr",
      950: "big5",
      874: "windows-874",
      10000: "macintosh",
    } as Record<number, string>
  )[codePage] ?? `windows-${codePage}`;

export function openRtf(bytes: ArrayBuffer): OfficeWorkerResult {
  if (bytes.byteLength > 8 * 1024 * 1024) throw new PreviewError({ code: "rtf-too-large" });
  // Keep byte offsets intact for binary destinations and multibyte code pages.
  const input = new Uint8Array(bytes);
  // Widen 0x00-0xFF directly; WHATWG latin1/iso-8859-1 remaps 0x80-0x9F via Windows-1252.
  const source = new TextDecoder("utf-16le").decode(new Uint16Array(input));
  if (!source.startsWith("{\\rtf")) throw new PreviewError({ code: "rtf-invalid" });
  let state = {
    skip: false,
    deleted: false,
    hiddenText: false,
    bold: false,
    italic: false,
    underline: false,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    decoder: new TextDecoder("windows-1252"),
  };
  // A font's \cpg, else its \fcharset, encodes the bytes written in that font. A \cpg inside
  // \fontfile encodes the font's file name instead.
  const fonts = new Map<number, TextDecoder>();
  let defaultFont = 0;
  const stack: (typeof state)[] = [];
  let html = "";
  const pages: { title: undefined; html: string }[] = [];
  let completedLength = 0;
  const finishPage = () => {
    if (pages.length >= 500) throw new PreviewError({ code: "rtf-too-many-pages" });
    pages.push({ title: undefined, html: `<p>${html}</p>` });
    completedLength += html.length;
    html = "";
  };
  let run = "";
  let fallback = 0;
  const hidden = (run = state) => run.skip || run.deleted || run.hiddenText;
  const dropDownChoice = rtfDropDownChoices(source);
  let shownEntry: number | undefined;
  const encoded = new Uint8Array(bytes.byteLength);
  let encodedLength = 0;
  const textRun = /[^\\{}\r\n]*/y;
  const decodeBytes = () => {
    if (!encodedLength) return;
    run += escape(
      (fonts.get(state.font) ?? state.decoder).decode(encoded.subarray(0, encodedLength)),
    );
    encodedLength = 0;
  };
  const flush = () => {
    decodeBytes();
    if (completedLength + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
    if (!run) return;
    let span = run;
    if (state.bold) span = `<strong>${span}</strong>`;
    if (state.italic) span = `<em>${span}</em>`;
    if (state.underline) span = `<u>${span}</u>`;
    html += span;
    run = "";
  };
  const emit = (value: string, skip = hidden()) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (skip) return;
    decodeBytes();
    run += escape(value);
    if (completedLength + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
  };
  const emitByte = (value: number) => {
    if (fallback > 0) fallback--;
    else if (!hidden()) encoded[encodedLength++] = value;
  };
  for (let i = 0; i < source.length;) {
    const char = source[i++];
    if (char === "{") {
      flush();
      fallback = 0;
      if (stack.length > 100) throw new PreviewError({ code: "rtf-too-deep" });
      stack.push({ ...state });
    } else if (char === "}") {
      flush();
      fallback = 0;
      const parent = stack.pop();
      if (!parent) throw new PreviewError({ code: "rtf-damaged" });
      state = parent;
    } else if (char === "\\") {
      const next = source[i];
      if (next === "'") {
        const hex = source.slice(i + 1, i + 3);
        if (!/^[\da-f]{2}$/i.test(hex)) throw new PreviewError({ code: "rtf-byte-escape" });
        i += 3;
        emitByte(Number.parseInt(hex, 16));
        continue;
      }
      // \u, \uc and skipped fallbacks change no formatting, so a character written as two \u
      // words stays in one run.
      if (fallback === 0 && !/^uc?-?\d/.test(source.slice(i, i + 4))) flush();
      if (next === "\\" || next === "{" || next === "}") {
        i++;
        emit(next);
        continue;
      }
      if (next === "*") {
        state.skip = true;
        i++;
        continue;
      }
      const match = /^([a-z]+)(-?\d+)? ?/i.exec(source.slice(i));
      if (!match) {
        const character = RTF_CHARACTERS.get(next!);
        if (character) emit(character);
        // A backslash before a line break is \par; TextEdit ends paragraphs this way.
        else if (next === "\n" || next === "\r") {
          if (fallback > 0) fallback--;
          else if (!hidden()) html += "<br>";
        }
        i++;
        continue;
      }
      i += match[0].length;
      const word = match[1];
      const arg = match[2] === undefined ? 1 : Number(match[2]);
      if (word === "bin") {
        if (!Number.isSafeInteger(arg) || arg < 0 || arg > source.length - i)
          throw new PreviewError({ code: "rtf-binary-data" });
        i += arg;
      }
      if (fallback > 0) {
        fallback--;
        continue;
      }
      if (word === "fonttbl") {
        state.fontTable = true;
        state.skip = true;
      } else if (word === "deff") state.font = defaultFont = arg;
      else if (word === "f") state.font = arg;
      else if (word === "fcharset" && state.fontTable) {
        const label = (
          {
            0: "windows-1252",
            1: state.decoder.encoding,
            77: "macintosh",
            128: "shift_jis",
            129: "euc-kr",
            134: "gbk",
            136: "big5",
            161: "windows-1253",
            162: "windows-1254",
            163: "windows-1258",
            177: "windows-1255",
            178: "windows-1256",
            186: "windows-1257",
            204: "windows-1251",
            222: "windows-874",
            238: "windows-1250",
            255: "ibm866",
          } as Record<number, string>
        )[arg];
        if (label) fonts.set(state.font, new TextDecoder(label));
      } else if (word === "fontfile") state.fontFile = true;
      else if (word === "cpg" && state.fontTable && !state.fontFile) {
        try {
          fonts.set(state.font, new TextDecoder(rtfCodePageLabel(arg)));
        } catch {
          // An unknown font code page leaves the font on its \fcharset.
        }
      } else if (word === "fldinst") {
        state.skip = true;
        const field = stack.at(-1);
        if (field && !hidden(field)) {
          shownEntry = dropDownChoice(i);
          const glyph = rtfSymbolField(source, i);
          if (glyph) emit(glyph, false);
        }
      } else if (word === "ffl" && i === shownEntry) {
        // A drop-down form field with no cached result shows the entry its instruction picks.
        state.skip = false;
      } else if (
        [
          "colortbl",
          "stylesheet",
          "info",
          "pict",
          "object",
          "header",
          "headerl",
          "headerr",
          "headerf",
          "footer",
          "footerl",
          "footerr",
          "footerf",
          "filetbl",
          "datastore",
          "themedata",
        ].includes(word!)
      )
        state.skip = true;
      else if (word === "mac") state.decoder = new TextDecoder("macintosh");
      else if (word === "ansicpg") {
        try {
          state.decoder = new TextDecoder(rtfCodePageLabel(arg));
        } catch {
          throw new PreviewError({ code: "rtf-code-page" });
        }
      } else if (word === "b") state.bold = arg !== 0;
      else if (word === "i") state.italic = arg !== 0;
      else if (word === "ul") state.underline = arg !== 0;
      else if (word === "ulnone") state.underline = false;
      else if (word === "deleted") state.deleted = arg !== 0;
      else if (word === "v") state.hiddenText = arg !== 0;
      else if (word === "plain")
        state = {
          ...state,
          deleted: false,
          hiddenText: false,
          bold: false,
          italic: false,
          underline: false,
          font: defaultFont,
        };
      else if (word === "uc") state.uc = Math.max(0, Math.min(10, arg));
      else if (word === "u") {
        fallback = 0;
        // TextEdit writes a soft line break as U+2028, where Chromium does not break the line.
        if (arg !== 0x2028) emit(String.fromCharCode(arg < 0 ? arg + 65536 : arg));
        else if (!hidden()) {
          flush();
          html += "<br>";
        }
        fallback = state.uc;
      } else if (!hidden() && word === "page") finishPage();
      else if (word === "cell") emit("\t", state.skip);
      else if (
        (!state.skip && word === "row") ||
        (!hidden() && (word === "par" || word === "line"))
      )
        html += "<br>";
      // Writers usually end the paragraph before these breaks; a second break would add a blank line.
      else if (!hidden() && (word === "sect" || word === "column")) {
        if (html && !html.endsWith("<br>")) html += "<br>";
      } else {
        const character = RTF_CHARACTERS.get(word!);
        if (character) emit(character);
      }
    } else if (char !== "\r" && char !== "\n" && char) {
      if (fallback > 0) {
        emitByte(char.charCodeAt(0));
        continue;
      }
      textRun.lastIndex = i;
      textRun.test(source);
      if (!hidden()) {
        encoded.set(input.subarray(i - 1, textRun.lastIndex), encodedLength);
        encodedLength += textRun.lastIndex - i + 1;
      }
      i = textRun.lastIndex;
    }
  }
  if (stack.length) throw new PreviewError({ code: "rtf-damaged" });
  flush();
  if (html || !pages.length) finishPage();
  return { type: "document", navigation: "page", pages };
}
