import { IMAGE_DIMENSIONS_HEADER_BYTES } from "@t3tools/shared/imageDimensions";
import { decodeHTMLAttribute } from "entities";
import type JSZip from "jszip";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import {
  closeRtfParagraph,
  RTF_LIST_BULLETS,
  isRtfTableParagraph,
  rtfCodePageDecoder,
  rtfFontDecoder,
  rtfStyleFlag,
  rtfSymbolField,
  symbolGlyph,
  symbolText,
  type RtfCharacterStyle,
  type RtfDecoder,
  type RtfParagraph,
} from "@t3tools/shared/rtf";
import { rtfDropDownChoices } from "@t3tools/shared/rtfFormField";

import {
  archivePath,
  escape,
  find,
  imageFits,
  parseXml,
  repeat,
  text,
  type XmlNode,
} from "./documentPreviewXml";
import { base64Bytes } from "../../lib/base64";
import { type OfficeWorkerResult, type NotebookCell } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";
import { officeXmlDecoder } from "./officeArchive";
import {
  joinNotebookText,
  notebookAttachedImages,
  notebookImage,
  notebookJsonText,
  notebookRecord as record,
} from "@t3tools/client-runtime/notebook-images";
import { isSignedNumberDisplay } from "@t3tools/client-runtime/signed-number";

const TABLE_PREVIEW_MAX_ROWS = 500;
const TABLE_PREVIEW_MAX_COLUMNS = 50;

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
function base64ImageFits(base64: string) {
  if (
    !/^[a-z\d+/]*={0,2}$/i.test(base64) ||
    base64.length % 4 === 1 ||
    (base64.endsWith("=") && base64.length % 4 !== 0)
  )
    return false;
  const prefix = base64.slice(0, 4 * Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3));
  const header = base64Bytes(prefix);
  if (imageFits(header)) return true;
  // A JPEG frame header can follow any amount of metadata, past the prefix.
  return (
    prefix.length < base64.length &&
    header[0] === 0xff &&
    header[1] === 0xd8 &&
    imageFits(base64Bytes(base64))
  );
}
function htmlImagesFit(html: string) {
  // HTML attribute entities can obscure a data URL until the client parses it.
  for (const match of decodeHTMLAttribute(html).matchAll(
    /(?<=[\t\n\f\r "'/])src[\t\n\f\r ]*=[\t\n\f\r ]*(["'])[\t\n\f\r ]*data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/\t\n\f\r ]*(?:=[\t\n\f\r ]*){0,2})\1|data:image\/(?:png|jpe?g|gif|webp);base64,([a-z\d+/]*={0,2})/gi,
  ))
    if (!base64ImageFits(match[2]?.replaceAll(/[\t\n\f\r ]/g, "") ?? match[3]!)) return false;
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
type OdfFormat = {
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly strike?: boolean | undefined;
  readonly script?: OdsScript | undefined;
  /** Shown in the Symbol font, whose characters Writer keeps as U+F020 to U+F0FF. */
  readonly symbol?: boolean | undefined;
  readonly hidden?: boolean | undefined;
};
type OdfStyles = {
  /** What a text, paragraph or shape style sets, its parents included; undefined where it sets nothing. */
  readonly format: (
    family: "text" | "paragraph" | "graphic" | "presentation",
    name: string | undefined,
  ) => OdfFormat;
  /** The checkbox that a list style draws as its bullet on this level. */
  readonly checkbox: (listStyle: string, level: number) => string | undefined;
  /** How a list style numbers this level; its format is empty for a level without markers. */
  readonly number: (listStyle: string, level: number) => OdfListNumber | undefined;
};
type OdfListNumber = {
  readonly format: string;
  readonly prefix: string;
  readonly suffix: string | undefined;
  readonly start: number | undefined;
};
// Real documents nest a few styles; the cap keeps a crafted chain from being walked for every style.
const ODF_STYLE_MAX_PARENTS = 100;
// `common` holds the named styles of styles.xml. A style's parent is always a named one, so an
// automatic style of content.xml can share its parent's name.
function odfStyles(content: XmlNode, common: XmlNode | null): OdfStyles {
  const named = new Map<string, XmlNode>();
  const automatic = new Map<string, XmlNode>();
  const lists = new Map<string, XmlNode>();
  const fonts = new Map<string, string>();
  const collect = (part: XmlNode, styles: Map<string, XmlNode>) => {
    for (const style of find(part, "style:style", "office:body"))
      if (style.attrs["style:name"])
        styles.set(`${style.attrs["style:family"]}\n${style.attrs["style:name"]}`, style);
    for (const list of find(part, "text:list-style", "office:body"))
      if (list.attrs["style:name"]) lists.set(list.attrs["style:name"], list);
  };
  for (const part of [common, content])
    for (const face of part ? find(part, "style:font-face", "office:body") : [])
      if (face.attrs["style:name"])
        fonts.set(face.attrs["style:name"], face.attrs["svg:font-family"] ?? "");
  if (common) for (const part of find(common, "office:styles")) collect(part, named);
  collect(content, automatic);

  const formats = new Map<string, OdfFormat>();
  const read = (family: string, key: string): OdfFormat => {
    const found: Record<string, string> = {};
    let font: string | undefined;
    let style = automatic.get(key) ?? named.get(key);
    for (let depth = 0; style && depth < ODF_STYLE_MAX_PARENTS; depth++) {
      const properties = style.children.find((child) => child.name === "style:text-properties");
      for (const [name, value] of Object.entries(properties?.attrs ?? {}))
        found[name] ??= value.trim();
      // style:font-name names a declaration, which Writer may call "Symbol1".
      const face = properties?.attrs["style:font-name"];
      font ??= face === undefined ? properties?.attrs["fo:font-family"] : (fonts.get(face) ?? face);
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
      symbol: font === undefined ? undefined : /^(['"]?)symbol\1$/i.test(font.trim()),
      hidden: found["text:display"] ? found["text:display"] === "none" : undefined,
    };
  };
  const levels = new Map<string, Map<string, XmlNode>>();
  // The first bullet and number entry of each level, since a list style can have many entries.
  const listLevel = (listStyle: string, kind: "bullet" | "number", level: number) => {
    let entries = levels.get(listStyle);
    if (!entries) {
      levels.set(listStyle, (entries = new Map()));
      for (const entry of lists.get(listStyle)?.children ?? []) {
        if (
          entry.name === "text:list-level-style-number" &&
          entry.attrs["style:num-format"] === undefined
        )
          continue;
        const key = `${entry.name}\n${entry.attrs["text:level"]}`;
        if (!entries.has(key)) entries.set(key, entry);
      }
    }
    return entries.get(`text:list-level-style-${kind}\n${level}`)?.attrs;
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
      const bullet = listLevel(listStyle, "bullet", level)?.["text:bullet-char"];
      return bullet && /^[\u2610-\u2612]$/.test(bullet) ? bullet : undefined;
    },
    number: (listStyle, level) => {
      const attrs = listLevel(listStyle, "number", level);
      return attrs
        ? {
            format: attrs["style:num-format"] ?? "",
            prefix: attrs["style:num-prefix"] ?? "",
            suffix: attrs["style:num-suffix"],
            start: odfListStart(attrs),
          }
        : undefined;
    },
  };
}
function odfListStart(attrs: Record<string, string>): number | undefined {
  const start = attrs["text:start-value"]?.trim();
  if (!start || !/^[+-]?\d+$/.test(start)) return undefined;
  const value = Number(start);
  return value >= 0 && value <= 2_147_483_647 ? value : undefined;
}
// An item that only holds a nested list has no line of its own, so Writer draws no marker for it.
const odfMarkerlessItem = (item: XmlNode) =>
  item.name === "text:list-item" &&
  item.children.some((child) => child.name === "text:list") &&
  !item.children.some(isOdfParagraph);
const odfHasText = (node: XmlNode): boolean =>
  node.name !== "office:annotation" &&
  node.name !== "text:script" &&
  (node.children.length ? node.children.some(odfHasText) : text(node) !== "");
// Writer recomputes hidden-text and hidden-paragraph fields from text:condition on load and ignores
// the saved text:is-hidden, so only a literal condition can be decided here; others stay undecided.
function odfFieldHidden(field: XmlNode): boolean | undefined {
  const condition = (field.attrs["text:condition"] ?? "")
    .trim()
    .replace(/^ooow:/, "")
    .trim();
  if (!condition || /^false$/i.test(condition)) return false;
  if (/^true$/i.test(condition)) return true;
  return /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(condition) ? Number(condition) !== 0 : undefined;
}
// A frame or note anchored in a paragraph holds its own paragraphs, whose fields do not hide it.
const hiddenParagraphFields = (parent: XmlNode): XmlNode[] =>
  parent.children.flatMap((child) =>
    child.name === "text:hidden-paragraph"
      ? [child]
      : isOdfParagraph(child)
        ? []
        : hiddenParagraphFields(child),
  );
// What the text around a node passes down to it.
type OdfContext = {
  readonly styles: OdfStyles;
  readonly imageAlt: string;
  readonly inRepeatedRow: boolean;
  readonly format: OdfFormat;
  readonly heading: boolean;
  readonly list: {
    readonly style: string;
    readonly level: number;
    readonly number?: OdfListNumber | undefined;
  };
  /** The last number of each list so far, by its id and by its style and level. */
  readonly listEnds: Map<string, number>;
  /** The notes of the page, which follow its text. */
  readonly notes: string[];
  /** The slide being read; undefined for a text document. */
  readonly slide: OdfSlide | undefined;
};
type OdfSlide = {
  readonly number: number;
  readonly name: string;
  /** The last numbered list of the open shape or cell, which the next one of its kind continues. */
  run: { readonly kind: string; readonly last: number } | undefined;
};
const NO_LIST = { style: "", level: 0 };
const isOdfParagraph = (node: XmlNode) => node.name === "text:p" || node.name === "text:h";
function odfContext(node: XmlNode, context: OdfContext): OdfContext {
  const { styles } = context;
  const listStyle = node.attrs["text:style-name"] || context.list.style;
  const level = context.list.level + 1;
  const list =
    node.name === "text:list"
      ? { style: listStyle, level, number: styles.number(listStyle, level) }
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
      symbol: own.symbol ?? format.symbol,
      hidden: own.hidden ?? format.hidden,
    };
    if (node.name !== "text:span") heading = node.name === "text:h";
  } else if (
    (node.name.startsWith("draw:") && node.name !== "draw:text-box") ||
    node.name === "text:note-body"
  ) {
    // Text in a frame or note is not formatted like the text it is anchored in. Impress keeps the
    // formatting of a shape's own text in its drawing style, or a placeholder's presentation style.
    const drawing = node.attrs["draw:style-name"];
    format = {
      ...styles.format(
        drawing ? "graphic" : "presentation",
        drawing || node.attrs["presentation:style-name"],
      ),
      hidden: format.hidden,
    };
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
// Impress saves slide fields as placeholders and shows an unnamed slide's "pageN" as "Slide N".
function odfSlideField(node: XmlNode, slide: OdfSlide | undefined): string | undefined {
  if (!slide) return undefined;
  if (node.name === "text:page-number" && text(node) === "<number>") return String(slide.number);
  if (
    (node.name === "loext:page-name" || node.name === "text:page-name") &&
    text(node) === "<slide-name>"
  )
    return slide.name && slide.name !== `page${slide.number}`
      ? slide.name
      : // oxlint-disable-next-line t3code/no-untranslated-copy -- text of the slide itself, as Impress writes it
        `Slide ${slide.number}`;
  return undefined;
}
async function odfHtml(node: XmlNode, archive: JSZip, context: OdfContext): Promise<string> {
  const { imageAlt, inRepeatedRow } = context;
  const slideField = odfSlideField(node, context.slide);
  if (slideField !== undefined)
    return context.format.hidden ? "" : boundedMarkup(odfMarked(escape(slideField), context));
  if (
    context.format.hidden &&
    ["#text", "text:s", "text:tab", "text:line-break", "text:note", "draw:image"].includes(
      node.name,
    )
  )
    return "";
  if (node.name === "#text") {
    const value = context.format.symbol ? symbolText(text(node)) : text(node);
    return boundedMarkup(odfMarked(escape(value), context));
  }
  if (node.name === "text:s" || node.name === "text:tab") {
    const space =
      node.name === "text:tab" ? "&#9;" : " ".repeat(repeat(node.attrs["text:c"], 100, 0));
    return space && boundedMarkup(odfMarked(`<span data-odf-whitespace>${space}</span>`, context));
  }
  if (node.name === "text:line-break") return boundedMarkup("<br>");
  if (node.name === "text:hidden-text") {
    const value = node.attrs["text:string-value"];
    const fieldHidden = odfFieldHidden(node);
    if (fieldHidden) return "";
    if (fieldHidden === false && value !== undefined)
      return context.format.hidden ? "" : boundedMarkup(odfMarked(escape(value), context));
  }
  const paragraph = isOdfParagraph(node);
  if (paragraph) {
    const fields = hiddenParagraphFields(node);
    if (fields.length && fields.every((field) => odfFieldHidden(field))) return "";
  }
  if (node.name === "text:note") {
    const citation = find(node, "text:note-citation", "text:note-body").map(text).join("");
    const mark = `<sup>${escape(citation)}</sup>`;
    const [body] = find(node, "text:note-body");
    const note = body
      ? await odfHtml(body, archive, { ...context, heading: false, listEnds: new Map() })
      : "";
    const html = note.trimStart();
    context.notes.push(
      html.startsWith("<p>")
        ? `<p>${boundedMarkup(mark)}${html.slice(3)}`
        : `${boundedMarkup(`<p>${mark}</p>`)}${html}`,
    );
    return boundedMarkup(odfMarked(mark, context));
  }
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
    (node.name === "text:section" && node.attrs["text:display"]?.trim() === "none") ||
    // LibreOffice marks objects hidden on screen "none", or "printer" when they still print.
    ["none", "printer"].includes(node.attrs["drawooo:display"]?.trim() ?? "") ||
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
  if (context.slide && (node.name.startsWith("draw:") || node.name === "table:table-cell"))
    context.slide.run = undefined;
  for (const child of node.children) children += await odfHtml(child, archive, childContext);
  const { hidden } = childContext.format;
  if (paragraph && hidden && !children) return "";
  if (odfMarkerlessItem(node)) return children;
  const { number } = childContext.list;
  const numbered = node.name === "text:list" && number?.format ? number : undefined;
  const tags: Record<string, string> = {
    "text:p": "p",
    "text:h": "h2",
    "text:span": "span",
    "text:list": numbered ? "ol" : "ul",
    "text:list-item": "li",
    "table:table": "table",
    "table:table-row": "tr",
    "table:table-cell": "td",
    "text:ruby": "ruby",
    "text:ruby-text": "rt",
  };
  const outline = node.name === "text:h" ? Number(node.attrs["text:outline-level"]) : NaN;
  const tag =
    Number.isSafeInteger(outline) && outline >= 1 ? `h${Math.min(outline, 6)}` : tags[node.name];
  if (!tag || (tag === "span" && (hidden || !children))) return children;
  const count =
    tag === "tr"
      ? repeat(node.attrs["table:number-rows-repeated"], TABLE_PREVIEW_MAX_ROWS)
      : tag === "td"
        ? repeat(node.attrs["table:number-columns-repeated"], TABLE_PREVIEW_MAX_COLUMNS)
        : 1;
  let attributes = "";
  if (numbered) {
    const start = continueOdfList(node, numbered, childContext);
    if (start !== undefined) attributes += ` start="${start}"`;
    if (/^[aAiI]$/.test(numbered.format)) attributes += ` type="${numbered.format}"`;
  } else if (node.name === "text:list") {
    if (number) attributes += " data-odf-unmarked";
    if (context.slide && childContext.list.level === 1) context.slide.run = undefined;
  }
  const itemNumber = tag === "li" && context.list.number?.format ? context.list.number : undefined;
  if (itemNumber) {
    const { format, prefix, suffix } = itemNumber;
    const value = odfListStart(node.attrs);
    if (value !== undefined) attributes += ` value="${value}"`;
    // Writer draws a level's own prefix and suffix around each number, as in "(i)" or "1)".
    if (prefix || (suffix ?? ".") !== ".")
      attributes += ` data-odf-prefix="${escape(prefix)}" data-odf-suffix="${escape(suffix ?? "")}" data-odf-format="${escape(format)}"`;
  } else if (tag === "li" && node.children.some(isOdfParagraph)) {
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
  let content = children;
  if (paragraph) {
    // Writer shows a paragraph with no text as a blank line, but hides one whose text is all hidden;
    // an empty <p> collapses into the margins around it.
    if (!children) content = odfHasText(node) ? "" : "<br>";
    // A line break that ends a paragraph gives it one more, empty line in Writer; a <br> that ends a
    // block draws none.
    else if (/<br>(?:<\/span>)*$/.test(children)) content += "<br>";
  }
  const markup = `<${tag}${attributes}>${content}</${tag}>`;
  reserveMarkup(count * markup.length - children.length);
  return markup.repeat(count);
}
// Records where a numbered list ends, and returns its first number unless that is 1. A list split by a
// paragraph continues the one it names, or the last one in its style and level. Impress also counts the
// numbered lists of a shape or table cell as one run, over plain paragraphs, until a bullet list or
// another number format or start breaks it.
function continueOdfList(
  node: XmlNode,
  number: OdfListNumber,
  { list, listEnds, slide }: OdfContext,
): number | undefined {
  const styleKey = `${list.style}\n${list.level}`;
  const continueNumbering = node.attrs["text:continue-numbering"];
  const continueKey =
    node.attrs["text:continue-list"] ?? (continueNumbering === "true" ? styleKey : undefined);
  const kind = [number.format, number.prefix, number.suffix, number.start ?? 1].join("\n");
  const continued =
    continueKey !== undefined
      ? listEnds.get(continueKey)
      : list.level === 1 && continueNumbering === undefined && slide?.run?.kind === kind
        ? slide.run.last
        : undefined;
  let start = continued === undefined ? number.start : continued + 1;
  let seen = continued !== undefined;
  let last = (start ?? 1) - 1;
  for (const item of node.children) {
    if (item.name !== "text:list-item") continue;
    if (!odfMarkerlessItem(item)) last = odfListStart(item.attrs) ?? last + 1;
    else if (!seen) start = ++last + 1;
    seen = true;
  }
  listEnds.set(styleKey, last);
  if (slide && list.level === 1) slide.run = { kind, last };
  if (node.attrs["xml:id"]) listEnds.set(node.attrs["xml:id"], last);
  return start;
}
// It decides only formatting, lists and hidden objects, so a bad part must not fail the preview.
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

// A drawing can contain paragraphs of its own, even when anchored inside cell text.
function withoutOdsDrawings(node: XmlNode): XmlNode | undefined {
  if (node.name.startsWith("draw:")) return undefined;
  let children: XmlNode[] | undefined;
  for (const [index, child] of node.children.entries()) {
    const content = withoutOdsDrawings(child);
    if (content !== child) children ??= node.children.slice(0, index);
    if (content) children?.push(content);
  }
  return children ? { ...node, children } : node;
}
function odsCellText(cell: XmlNode, scripts: ReadonlyMap<string, OdsScript>): string {
  const paragraphs = cell.children
    .filter((child) => child.name !== "office:annotation")
    .map(withoutOdsDrawings)
    .flatMap((child) => (!child ? [] : child.name === "text:p" ? [child] : find(child, "text:p")))
    .map((paragraph) => text(scripts.size ? withScriptNumbers(paragraph, scripts) : paragraph));
  return paragraphs.some(Boolean) ? paragraphs.join("\n") : "";
}
function odsColumnRunEnd(node: XmlNode, start: number): number {
  const end = start + repeat(node.attrs["table:number-columns-repeated"], Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(end)) throw new PreviewError({ code: "repeated-content-invalid" });
  return end;
}

export async function openDocument(
  archive: JSZip,
  kind: "odt" | "ods" | "odp",
): Promise<Extract<OfficeWorkerResult, { type: "document" | "ods" }>> {
  markupBytes = 0;
  const content = await archive.file("content.xml")?.async("uint8array");
  if (!content?.length) throw new PreviewError({ code: "odf-no-content" });
  const root = parseXml(officeXmlDecoder(content).decode(content));
  if (kind === "ods") {
    const tables = find(root, "table:table");
    if (!tables.length || tables.length > 100) throw new PreviewError({ code: "ods-sheet-count" });
    const hidden = new Set<string>();
    for (const style of find(root, "style:style", "office:body")) {
      const name = style.attrs["style:name"];
      if (
        name &&
        style.attrs["style:family"] === "table" &&
        find(style, "style:table-properties")[0]?.attrs["table:display"]?.trim() === "false"
      )
        hidden.add(name);
    }
    const visible = tables.filter((table) => !hidden.has(table.attrs["table:style-name"] ?? ""));
    if (!visible.length) throw new PreviewError({ code: "ods-sheet-count" });
    const scripts = odsScripts(root);
    let cellBytes = 0;
    return {
      type: "ods",
      sheets: visible.map((table) => {
        const rows: string[][] = [];
        const signedNumberColumns: Record<number, number[]> = {};
        const rowIndexes: number[] = [];
        let truncated = false;
        const pendingEmptyRows: number[] = [];
        // Calc hides rows and columns whose table:visibility is collapse or filter. The preview drops
        // them and labels the rest with their real positions, so addresses still match Calc.
        const shown = (node: XmlNode) =>
          !["collapse", "filter"].includes(node.attrs["table:visibility"]?.trim() ?? "");
        const columnIndexes: number[] = [];
        const omittedColumns: { start: number; end: number }[] = [];
        const addVisibleColumns = (start: number, end: number) => {
          while (start < end && columnIndexes.length < TABLE_PREVIEW_MAX_COLUMNS)
            columnIndexes.push(start++);
          if (start < end) omittedColumns.push({ start, end });
        };
        // Skip hidden runs without expanding them into individual columns.
        let sourceColumn = 0;
        let hidesColumns = false;
        for (const column of find(table, "table:table-column")) {
          const end = odsColumnRunEnd(column, sourceColumn);
          if (shown(column)) addVisibleColumns(sourceColumn, end);
          else hidesColumns = true;
          sourceColumn = end;
        }
        addVisibleColumns(sourceColumn, Number.MAX_SAFE_INTEGER);
        let sourceRow = 0;
        let hidesRows = false;
        for (const row of find(table, "table:table-row")) {
          const firstRow = sourceRow;
          sourceRow += repeat(row.attrs["table:number-rows-repeated"], Number.MAX_SAFE_INTEGER);
          if (!shown(row)) {
            hidesRows = true;
            continue;
          }
          const cells: string[] = [];
          const signedColumns: number[] = [];
          let column = 0;
          for (const cell of row.children.filter((child) =>
            ["table:table-cell", "table:covered-table-cell"].includes(child.name),
          )) {
            const display = odsCellText(cell, scripts);
            const value =
              cell.name === "table:covered-table-cell" ||
              // An empty display paragraph is how Calc stores a value its number format hides.
              (!display &&
                cell.children.some((child) => child.name === "text:p" && !child.children.length))
                ? ""
                : display ||
                  cell.attrs["office:value"] ||
                  cell.attrs["office:date-value"] ||
                  cell.attrs["office:time-value"] ||
                  cell.attrs["office:boolean-value"] ||
                  cell.attrs["office:string-value"] ||
                  "";
            const end = odsColumnRunEnd(cell, column);
            if ((columnIndexes[cells.length] ?? Infinity) < end && value.length > 10_000)
              throw new PreviewError({ code: "ods-cell-too-large" });
            const type = cell.attrs["office:value-type"];
            const signedNumber =
              (type === "float" || type === "percentage" || type === "currency") &&
              isSignedNumberDisplay(value);
            while ((columnIndexes[cells.length] ?? Infinity) < end) {
              if (signedNumber) signedColumns.push(cells.length);
              cells.push(value);
            }
            if (value && !truncated) {
              // Find the first omitted range whose exclusive end is after this run starts.
              let lower = 0;
              let upper = omittedColumns.length;
              while (lower < upper) {
                const middle = Math.floor((lower + upper) / 2);
                if (omittedColumns[middle]!.end <= column) lower = middle + 1;
                else upper = middle;
              }
              truncated = (omittedColumns[lower]?.start ?? Infinity) < end;
            }
            column = end;
          }
          while (cells.at(-1) === "") cells.pop();
          const count = Math.min(sourceRow - firstRow, TABLE_PREVIEW_MAX_ROWS + 1);
          if (!cells.length) {
            for (let i = 0; i < count && pendingEmptyRows.length <= TABLE_PREVIEW_MAX_ROWS; i++)
              pendingEmptyRows.push(firstRow + i);
            continue;
          }
          for (const index of pendingEmptyRows) {
            if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
            rows.push([]);
            rowIndexes.push(index);
          }
          pendingEmptyRows.length = 0;
          if (rows.length + count > TABLE_PREVIEW_MAX_ROWS) truncated = true;
          if (rows.length >= TABLE_PREVIEW_MAX_ROWS) break;
          for (let i = 0; i < count && rows.length < TABLE_PREVIEW_MAX_ROWS; i++) {
            cellBytes += cells.reduce((size, cell) => size + cell.length, 0);
            if (cellBytes > 8 * 1024 * 1024) throw new PreviewError({ code: "ods-too-much-text" });
            if (signedColumns.length) signedNumberColumns[rows.length] = signedColumns;
            rows.push(cells);
            rowIndexes.push(firstRow + i);
          }
        }
        return {
          name: table.attrs["table:name"]?.trim() ? table.attrs["table:name"] : undefined,
          rows,
          signedNumberColumns,
          rowCount: rows.length,
          columns: rows.length && rows.reduce((columns, row) => Math.max(columns, row.length), 1),
          truncated,
          rowIndexes: hidesRows ? rowIndexes : undefined,
          columnIndexes: hidesColumns ? columnIndexes : undefined,
        };
      }),
    };
  }
  const pages = kind === "odp" ? find(root, "draw:page") : find(root, "office:text");
  if (!pages.length || pages.length > 500) throw new PreviewError({ code: "odf-page-count" });
  const namedStyles = await readNamedStyles(archive);
  odfHiddenLayers = kind === "odp" && namedStyles ? hiddenLayers(namedStyles) : new Set();
  const context = {
    styles: odfStyles(root, namedStyles),
    imageAlt: "",
    inRepeatedRow: false,
    format: {},
    heading: false,
    list: NO_LIST,
  };
  const rendered = [];
  for (const page of pages) {
    const notes: string[] = [];
    const name = page.attrs["draw:name"]?.trim() ?? "";
    const slide =
      kind === "odp" ? { number: rendered.length + 1, name, run: undefined } : undefined;
    const html = await odfHtml(page, archive, { ...context, listEnds: new Map(), notes, slide });
    rendered.push({
      title: name ? page.attrs["draw:name"] : undefined,
      html: notes.length ? `${html}${boundedMarkup("<hr>")}${notes.join("")}` : html,
    });
  }
  return { type: "document", navigation: kind === "odp" ? "slide" : "page", pages: rendered };
}
const NOTEBOOK_TEXT_LIMIT = 256_000;
function notebookText(value: unknown, limit = NOTEBOOK_TEXT_LIMIT): string {
  const result = joinNotebookText(value);
  if (result.length > limit) throw new PreviewError({ code: "notebook-cell-too-large" });
  return result;
}
// IPython traceback frames carry ANSI SGR colors and may omit a final newline.
function tracebackLines(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const frames = value
    .filter((frame): frame is string => typeof frame === "string")
    .map(terminalOutputPlainText);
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
  // Jupyter writes an empty or control-only text/plain beside the Markdown it renders.
  const plain = terminalOutputPlainText(notebookText(data["text/plain"]));
  const trimmedPlain = plain.trim();
  const plainIsBlank = !trimmedPlain;
  if (!plainIsBlank && output.text == null && output.output_type !== "stream") {
    const label = /^<IPython\.core\.display\.(JSON|Markdown|Math|Latex) object>$/.exec(
      trimmedPlain,
    );
    if (label?.[1] === "JSON") {
      return notebookJsonText(data["application/json"], NOTEBOOK_TEXT_LIMIT) || plain;
    }
    if (label) {
      // This source is optional; when oversized, keep the label instead of failing the preview.
      const mime = label[1] === "Markdown" ? "text/markdown" : "text/latex";
      const raw = notebookText(data[mime], Infinity);
      const source = raw.length > NOTEBOOK_TEXT_LIMIT ? "" : terminalOutputPlainText(raw);
      if (source.trim()) return source;
    }
    return plain;
  }
  // Oversized LaTeX is left out instead of failing the preview.
  const latexFits = notebookText(data["text/latex"], Infinity).length <= NOTEBOOK_TEXT_LIMIT;
  const raw = notebookText(
    output.text ??
      (plainIsBlank ? undefined : data["text/plain"]) ??
      data["text/markdown"] ??
      (latexFits ? data["text/latex"] : undefined) ??
      tracebackLines(output.traceback),
  );
  const text = terminalOutputPlainText(raw);
  if (text.trim()) return text;
  if (output.output_type !== "error") {
    return notebookJsonText(data["application/json"], NOTEBOOK_TEXT_LIMIT);
  }
  return [output.ename, output.evalue]
    .filter((part) => typeof part === "string")
    .map((part) => terminalOutputPlainText(notebookText(part)))
    .filter((part) => part.trim().length > 0)
    .join(": ");
}
function notebookStream(output: unknown) {
  if (
    !output ||
    typeof output !== "object" ||
    !("output_type" in output) ||
    output.output_type !== "stream" ||
    !("name" in output) ||
    (output.name !== "stdout" && output.name !== "stderr") ||
    !("text" in output) ||
    (typeof output.text !== "string" && !Array.isArray(output.text)) ||
    "data" in output
  ) {
    return undefined;
  }
  return { name: output.name, text: output.text };
}

function* notebookOutputGroups(outputs: readonly unknown[]) {
  let streamName: string | undefined;
  let chunks: string[] = [];
  for (const output of outputs) {
    const stream = notebookStream(output);
    if (streamName !== undefined && streamName !== stream?.name) {
      yield { kind: "stream" as const, text: chunks.join("") };
      chunks = [];
    }
    streamName = stream?.name;
    if (stream) chunks.push(notebookText(stream.text));
    else yield { kind: "output" as const, output };
  }
  if (streamName !== undefined) yield { kind: "stream" as const, text: chunks.join("") };
}

export function openNotebook(bytes: ArrayBuffer): OfficeWorkerResult {
  if (bytes.byteLength > 8 * 1024 * 1024) throw new PreviewError({ code: "notebook-too-large" });
  const notebook = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 500)
    throw new PreviewError({ code: "notebook-unsupported" });
  const metadata = record(notebook.metadata);
  const kernelspec = record(metadata.kernelspec);
  const explicitLanguage = [record(metadata.language_info).name, kernelspec.language].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  const kernelName = typeof kernelspec.name === "string" ? kernelspec.name.toLowerCase() : "";
  // ipykernel names its kernel "python3"; IJulia writes "julia-<spec>-<debug>-<major>.<minor>".
  const language =
    (
      explicitLanguage ??
      (kernelName === "python3" ? "python" : /^julia(?:-|$)/.test(kernelName) ? "julia" : "")
    )
      .replaceAll(/[^a-z\d+#-]/gi, "")
      .slice(0, 40) || "text";
  const cells: NotebookCell[] = notebook.cells.map((value) => {
    const cell = record(value);
    // Count outputs as shown: consecutive stream records of one name join into one block.
    const outputs = Array.from(
      notebookOutputGroups(Array.isArray(cell.outputs) ? cell.outputs : []),
    );
    if (outputs.length > 100) throw new PreviewError({ code: "notebook-too-many-outputs" });
    return {
      kind: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: notebookText(cell.source),
      images:
        cell.cell_type === "markdown"
          ? notebookAttachedImages(cell.attachments, base64ImageFits)
          : undefined,
      outputs: outputs
        .map((group) => {
          if (group.kind === "stream")
            return { kind: "text" as const, text: terminalOutputPlainText(group.text) };
          const output = record(group.output);
          const data = record(output.data);
          const image = notebookImage(data, base64ImageFits, () => {
            throw new PreviewError({ code: "notebook-cell-too-large" });
          });
          if (image) {
            // This text is optional; when oversized, keep the image instead of failing the preview.
            const raw = notebookText(data["text/plain"], Infinity);
            return {
              kind: "image" as const,
              text: image,
              fallback: raw.length > NOTEBOOK_TEXT_LIMIT ? "" : terminalOutputPlainText(raw),
            };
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
  ["zwnbo", "\u2060"],
  ["zwnj", "\u200c"],
  ["zwj", "\u200d"],
  ["ltrmark", "\u200e"],
  ["rtlmark", "\u200f"],
]);

const RTF_UNDERLINE_WORD =
  /^(?:ul|uld|uldash|uldashd|uldashdd|uldb|ulhair|ulhwave|ulldash|ulth|ulthd|ulthdash|ulthdashd|ulthdashdd|ulthldash|ululdbwave|ulw|ulwave)$/;

// Text on either side of these belongs to different paragraphs, cells or pages.
const RTF_LINE_SCOPE_END = /^(?:cell|nestcell|row|nestrow|sect|column|page)$/;

// LibreOffice saves ruby text as EQ \\o\\ad(\\s\\up 9(reading),base) with an empty result.
// Only formatting, escapes and plain \u characters may be in it: breaks, notes and nested fields
// would change the text around the field. No two alternatives may match the same text, or a field
// with many formatting words takes exponential time.
const RTF_FORMAT = String.raw`\\(?:a?[bfi]|a?fs|f?cs|c[bf]|uc|ul[a-z]*|strike|up|dn|super|sub|nosupersub|plain|lang[a-z]*|kerning|expnd(?:tw)?|charscalex|highlight|noproof|rtlch|ltrch|loch|hich|dbch|(?:ins|char|del)?rsid)-?\d*(?![\w-])`;
const RTF_EMPTY_EQ_FIELD = new RegExp(
  String.raw`^(?:${RTF_FORMAT}|[\s{}])*EQ (?:${RTF_FORMAT}|\\(?:[\\{}~_-]|'(?!0)|u(?!(?:0*(?:9|1[03]|823[23]|6554[569])|-0*(?:5730[34]|6552[367]))\D)-?0*[1-9]\d{0,4}(?!\d))|[^\\])*\{\\fldrslt(?:${RTF_FORMAT}|\s|\{(?:${RTF_FORMAT}|\s)*\})*\}\s*\}`,
);
const RTF_RUBY =
  /^ *EQ (?=.*\) *$)(?:[^\\]|\\(?!o))*\\o(?:\\a[lcrd])?\(\\s\\up ?\d+\((.+?)\),(.+)\) *$/;

export function openRtf(bytes: ArrayBuffer): OfficeWorkerResult {
  if (bytes.byteLength > 8 * 1024 * 1024) throw new PreviewError({ code: "rtf-too-large" });
  // Keep byte offsets intact for binary destinations and multibyte code pages.
  const input = new Uint8Array(bytes);
  // Widen 0x00-0xFF directly; WHATWG latin1/iso-8859-1 remaps 0x80-0x9F via Windows-1252.
  const source = new TextDecoder("utf-16le").decode(new Uint16Array(input));
  if (!source.startsWith("{\\rtf")) throw new PreviewError({ code: "rtf-invalid" });
  let state = {
    skip: false,
    nestedTableProperties: false,
    // \v and \deleted written in the run win over its character style's.
    deleted: undefined as boolean | undefined,
    hiddenText: undefined as boolean | undefined,
    styleDeleted: false,
    styleHidden: false,
    // The enclosing group's style flags, for a style that sets neither.
    inheritedDeleted: false,
    inheritedHidden: false,
    stylesheet: false,
    definedStyle: undefined as RtfCharacterStyle | undefined,
    paragraph: { inTable: false } as RtfParagraph,
    // The first held line of the open text box; the lines before it belong to the text around it.
    lineStart: 0,
    // A text box in a cell stays in that cell after its own \pard.
    storyInTable: false,
    // Paragraphs of a footnote or text box start no page of their own.
    inBodyText: true,
    pageBreakBefore: false,
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    script: null as "sup" | "sub" | null,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    listText: false,
    decoder: new TextDecoder("windows-1252") as RtfDecoder,
    // The html before an open EQ field, whose code is collected in html on its own.
    beforeEquation: undefined as string | undefined,
  };
  // A font's \cpg, else its \fcharset, encodes the bytes written in that font. A \cpg inside
  // \fontfile encodes the font's file name instead.
  const characterStyles = new Map<number, RtfCharacterStyle>();
  const fontCharsets = new Map<number, RtfDecoder>();
  const fontCodePages = new Map<number, RtfDecoder>();
  // Word writes its Symbol and Wingdings list bullets as bytes in a symbol font (\fcharset2).
  const symbolFonts = new Set<number>();
  const symbolNamedFonts = new Set<number>();
  // A font entry's own text up to its ";", not its nested {\*\panose} or {\*\falt} groups.
  let fontName: { depth: number; text: string } | undefined;
  const symbolCharacter = (code: number) =>
    symbolNamedFonts.has(state.font) ? symbolGlyph(code) : undefined;
  let defaultFont = 0;
  const stack: (typeof state)[] = [];
  let html = "";
  const pages: { title: undefined; html: string }[] = [];
  let completedLength = 0;
  // The length of html when it last ended in <br>, or -1. Reading the end of html instead would copy
  // the whole page for every break.
  let breakEnd = -1;
  const addBreak = () => {
    html += "<br>";
    breakEnd = html.length;
  };
  // A table cell's lines share its column, so the row stays on one line.
  const breakLine = () => {
    if (state.paragraph.inTable) html += " ";
    else addBreak();
  };
  // \pard and \intbl can follow the text they format, so the text before each \line or encoded
  // line break waits here until its paragraph ends.
  const heldLines: { html: string; end: string; paragraph: RtfParagraph }[] = [];
  const holdLine = (end = "<br>") => {
    heldLines.push({ html, end, paragraph: state.paragraph });
    // Count each break as a space until its paragraph ends.
    completedLength += html.length + 1;
    html = "";
    breakEnd = -1;
  };
  const checkLength = () => {
    if (completedLength + html.length + run.length > 8 * 1024 * 1024)
      throw new PreviewError({ code: "rtf-too-much-content" });
  };
  const resolveLines = () => {
    if (heldLines.length <= state.lineStart) return;
    let resolved = "";
    let end = "";
    for (let i = state.lineStart; i < heldLines.length; i++) {
      const line = heldLines[i]!;
      end = isRtfTableParagraph(line.paragraph) ? " " : line.end;
      resolved += line.html + end;
      completedLength -= line.html.length + 1;
    }
    if (html ? html.length === breakEnd : end === "<br>") breakEnd = resolved.length + html.length;
    else breakEnd = -1;
    html = resolved + html;
    heldLines.length = state.lineStart;
    checkLength();
  };
  // The html up to the last nested row, and the tabs flushed after it. Reading the end of html
  // instead would copy the whole page for every row.
  let nestedRow: { html: string; tabs: number } | undefined;
  // Footnotes follow the page text, as in ODT previews. An open one keeps the body text it interrupts.
  let notes = "";
  let noteCount = 0;
  let openNote:
    | { depth: number; html: string; breakEnd: number; nestedRow: typeof nestedRow }
    | undefined;
  const finishPage = () => {
    // A page break consumes pending lines from every enclosing text box.
    if (state.lineStart) {
      for (const group of stack) group.lineStart = 0;
      state.lineStart = 0;
    }
    resolveLines();
    if (pages.length >= 500) throw new PreviewError({ code: "rtf-too-many-pages" });
    pages.push({
      title: undefined,
      html: `<p data-rtf-whitespace>${html}</p>${notes && `<hr>${notes}`}`,
    });
    completedLength += html.length;
    html = notes = "";
    breakEnd = -1;
    nestedRow = undefined;
  };
  // \pagebb lasts until \pard or the end of its group, so a paragraph that still has it when its
  // first output arrives starts a page. Past the page limit it stays on the last page instead of
  // refusing the file.
  let paragraphStarted = false;
  const startParagraph = () => {
    if (paragraphStarted || !state.inBodyText) return;
    paragraphStarted = true;
    if ((html || notes) && state.pageBreakBefore && pages.length < 499) finishPage();
  };
  const endParagraph = () => {
    if (state.inBodyText) paragraphStarted = false;
  };
  // The paragraphs of a table row stay together, so only the row can start a page.
  const endTextParagraph = () => {
    if (!isRtfTableParagraph(state.paragraph)) endParagraph();
  };
  const closeNote = () => {
    if (openNote?.depth !== stack.length) return;
    resolveLines();
    const note = `<p data-rtf-whitespace>${html}</p>`;
    notes += note;
    completedLength += note.length - openNote.html.length;
    ({ html, breakEnd, nestedRow } = openNote);
    openNote = undefined;
  };
  let run = "";
  let fallback = 0;
  const hidden = (run = state) =>
    run.skip || (run.deleted ?? run.styleDeleted) || (run.hiddenText ?? run.styleHidden);
  // A MACROBUTTON field's text follows this header; (?![ \r\n]) keeps a failed match linear.
  const macroButtonHeader =
    /^ *MACROBUTTON +[^\s\\{}]+ [ \r\n]*(?![ \r\n])(?=(?:[^\\{}]|\\[^])*\}\})/;
  const dropDownChoice = rtfDropDownChoices(source);
  let shownEntry: number | undefined;
  const encoded = new Uint8Array(bytes.byteLength);
  let encodedLength = 0;
  const textRun = /[^\\{}\r\n]*/y;
  const decodeBytes = () => {
    if (!encodedLength) return;
    const decoder = fontCodePages.get(state.font) ?? fontCharsets.get(state.font) ?? state.decoder;
    run += escape(decoder.decode(encoded.subarray(0, encodedLength)));
    encodedLength = 0;
  };
  const flush = () => {
    decodeBytes();
    checkLength();
    if (!run) return;
    let span = run;
    if (state.bold) span = `<strong>${span}</strong>`;
    if (state.italic) span = `<em>${span}</em>`;
    if (state.underline) span = `<u>${span}</u>`;
    if (state.strike) span = `<s>${span}</s>`;
    if (state.script) span = `<${state.script}>${span}</${state.script}>`;
    html += span;
    if (nestedRow && /^\t+$/.test(span)) nestedRow.tabs += span.length;
    run = "";
  };
  const emit = (value: string, skip = hidden()) => {
    if (fallback > 0) {
      fallback--;
      return;
    }
    if (skip) return;
    startParagraph();
    if (value === "\n" || value === "\r") {
      flush();
      holdLine(value);
      return;
    }
    decodeBytes();
    run += escape(value);
    checkLength();
  };
  const emitByte = (value: number) => {
    if (state.fontTable && fontName?.depth === stack.length) {
      if (value !== 0x3b) fontName.text += String.fromCharCode(value);
      else {
        if (fontName.text.trim().toLowerCase() === "symbol") symbolNamedFonts.add(state.font);
        fontName = undefined;
      }
    }
    const bullet =
      state.listText && symbolFonts.has(state.font) && RTF_LIST_BULLETS.get(0xf000 + value);
    if (bullet) emit(bullet);
    else if (value === 10 || value === 13) emit(String.fromCharCode(value));
    else if (fallback > 0) fallback--;
    else if (!hidden()) {
      startParagraph();
      encoded[encodedLength++] = value;
    }
  };
  const nestedTablePropertiesHeader = /[\r\n]*\\\*[\r\n]*\\nesttableprops(?![A-Za-z])/y;
  // OpenOffice and StarWriter star the character style of a text run: {\*\cs7 text}.
  const keptOptionalDestination = /\*[\r\n]*\\(?:(?:shpinst|footnote)(?![A-Za-z])|cs-?\d)/y;
  // \upr pairs an ANSI group with a {\*\ud} Unicode group; find where the Unicode text starts.
  const rtfToken = /[{}]|\\(?:bin(\d+) ?|[^])/g;
  const unicodeHeader = /[\r\n]*\{[\r\n]*\\\*[\r\n]*\\ud(?![A-Za-z]|-?\d) ?/y;
  const unicodeBody = (start: number) => {
    let depth = 0;
    rtfToken.lastIndex = start;
    for (let token; (token = rtfToken.exec(source)) && (depth || token[0] === "{");) {
      if (token[0] === "{") depth++;
      else if (token[1]) rtfToken.lastIndex += Number(token[1]);
      else if (token[0] === "}" && !--depth) {
        unicodeHeader.lastIndex = rtfToken.lastIndex;
        return unicodeHeader.test(source) ? unicodeHeader.lastIndex : undefined;
      }
    }
  };
  const enterGroup = () => {
    if (stack.length > 100) throw new PreviewError({ code: "rtf-too-deep" });
    stack.push({ ...state });
    state.paragraph = { inTable: state.paragraph.inTable };
    state.definedStyle = undefined;
    state.inheritedDeleted = state.styleDeleted;
    state.inheritedHidden = state.styleHidden;
  };
  for (let i = 0; i < source.length;) {
    const char = source[i++];
    if (char === "{") {
      flush();
      fallback = 0;
      enterGroup();
      // Only this destination's own row marker can render while its contents are skipped.
      nestedTablePropertiesHeader.lastIndex = i;
      state.nestedTableProperties = !state.skip && nestedTablePropertiesHeader.test(source);
    } else if (char === "}") {
      flush();
      fallback = 0;
      closeNote();
      const parent = stack.pop();
      if (!parent) throw new PreviewError({ code: "rtf-damaged" });
      if (state.paragraph.textBox) resolveLines();
      closeRtfParagraph(state.paragraph, parent.paragraph);
      const { beforeEquation } = state;
      state = parent;
      if (beforeEquation !== undefined && state.beforeEquation === undefined) {
        const ruby = RTF_RUBY.exec(html.replaceAll(/<[^>]*>/g, ""));
        html = beforeEquation;
        if (ruby) run = `<ruby>${ruby[2]}<rt>${ruby[1]}</rt></ruby>`;
      }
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
        // Shape instructions are an optional destination, but a text box keeps its text there.
        keptOptionalDestination.lastIndex = i;
        if (!keptOptionalDestination.test(source)) state.skip = true;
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
          else if (!hidden()) {
            startParagraph();
            breakLine();
            resolveLines();
            endTextParagraph();
          }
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
      if (RTF_LINE_SCOPE_END.test(word!) && (!state.skip || state.nestedTableProperties))
        resolveLines();
      if (word === "fonttbl") {
        state.fontTable = true;
        state.skip = true;
      } else if (word === "deff") state.font = defaultFont = arg;
      else if (word === "f") {
        state.font = arg;
        if (state.fontTable) {
          fontCharsets.delete(arg);
          fontCodePages.delete(arg);
          symbolFonts.delete(arg);
          symbolNamedFonts.delete(arg);
          fontName = { depth: stack.length, text: "" };
        }
      } else if (word === "fcharset" && state.fontTable) {
        const fontDecoder = rtfFontDecoder(arg);
        if (fontDecoder) fontCharsets.set(state.font, fontDecoder);
        else if (arg === 1) fontCharsets.delete(state.font);
        else if (arg === 2) symbolFonts.add(state.font);
      } else if (word === "fontfile") state.fontFile = true;
      else if (word === "upr") {
        const body = unicodeBody(i);
        // Skip the ANSI group and enter the Unicode group as if its header were read.
        if (body !== undefined) {
          enterGroup();
          i = body;
        }
      } else if (word === "cpg" && state.fontTable && !state.fontFile) {
        // An unknown font code page leaves the font on its \fcharset.
        const fontDecoder = rtfCodePageDecoder(arg);
        if (fontDecoder) fontCodePages.set(state.font, fontDecoder);
      } else if (word === "fldinst") {
        state.skip = true;
        // LibreOffice saves a placeholder as a MACROBUTTON field with no result; Word and LibreOffice show its text.
        const button = macroButtonHeader.exec(source.slice(i, i + 4096));
        const field = stack.at(-1);
        if (button && field && !hidden(field)) {
          state.skip = false;
          i += button[0].length;
        } else if (field && !hidden(field)) {
          shownEntry = dropDownChoice(i);
          const glyph = rtfSymbolField(source, i);
          if (glyph) emit(glyph, false);
          else if (RTF_EMPTY_EQ_FIELD.test(source.slice(i, i + 4096))) {
            startParagraph();
            state.beforeEquation = html;
            html = "";
            state.skip = false;
          }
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
          // Shape properties, and the drawing that repeats a shape for older readers.
          "sp",
          "shprslt",
          "nonesttables",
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
      ) {
        state.skip = true;
        if (word === "stylesheet") state.stylesheet = true;
      } else if (word === "cs" && match[2] !== undefined) {
        if (state.stylesheet) characterStyles.set(arg, (state.definedStyle = {}));
        else {
          state.styleDeleted =
            rtfStyleFlag(characterStyles, arg, "deleted") ?? state.inheritedDeleted;
          state.styleHidden =
            rtfStyleFlag(characterStyles, arg, "hiddenText") ?? state.inheritedHidden;
        }
      } else if (word === "sbasedon" && state.definedStyle) state.definedStyle.basedOn = arg;
      else if (word === "mac") state.decoder = new TextDecoder("macintosh");
      else if (word === "pc") state.decoder = rtfCodePageDecoder(437)!;
      else if (word === "pca") state.decoder = rtfCodePageDecoder(850)!;
      else if (word === "ansicpg") {
        const documentDecoder = rtfCodePageDecoder(arg);
        if (!documentDecoder) throw new PreviewError({ code: "rtf-code-page" });
        state.decoder = documentDecoder;
      } else if (word === "b") state.bold = arg !== 0;
      else if (word === "i") state.italic = arg !== 0;
      else if (RTF_UNDERLINE_WORD.test(word!)) state.underline = arg !== 0;
      else if (word === "ulnone") state.underline = false;
      else if (word === "strike" || word === "striked") state.strike = arg !== 0;
      else if (word === "super") state.script = "sup";
      else if (word === "sub") state.script = "sub";
      else if (word === "nosupersub") state.script = null;
      // \up and \dn raise or lower by half-points; LibreOffice writes them for x² and H₂O.
      else if (word === "up" || word === "dn")
        state.script = arg === 0 ? null : word === "up" ? "sup" : "sub";
      else if (word === "deleted") (state.definedStyle ?? state).deleted = arg !== 0;
      else if (word === "v") (state.definedStyle ?? state).hiddenText = arg !== 0;
      // \intbl is a paragraph property, so it lasts until \pard resets the paragraph.
      else if (word === "intbl" || word === "pard") {
        state.paragraph.inTable = word === "intbl" || state.storyInTable;
        if (word === "pard") state.pageBreakBefore = false;
      } else if (word === "pagebb") state.pageBreakBefore = arg !== 0;
      else if (word === "shptxt") {
        if (!hidden()) startParagraph();
        state.inBodyText = false;
        // The nested row is in the outer lines, which stay held while the box is open.
        if (heldLines.length > state.lineStart) nestedRow = undefined;
        // Paragraph breaks inside the box must leave the outer paragraph pending.
        state.lineStart = heldLines.length;
        state.paragraph.textBox = true;
        state.storyInTable = state.paragraph.inTable;
      } else if (word === "plain") {
        if (state.definedStyle) state.definedStyle.deleted = state.definedStyle.hiddenText = false;
        state = {
          ...state,
          deleted: undefined,
          hiddenText: undefined,
          styleDeleted: false,
          styleHidden: false,
          inheritedDeleted: false,
          inheritedHidden: false,
          bold: false,
          italic: false,
          underline: false,
          strike: false,
          script: null,
          font: defaultFont,
        };
      } else if (word === "uc") state.uc = Math.max(0, arg);
      // WordPad and older Word versions write list markers as \pntext.
      else if (word === "listtext" || word === "pntext") state.listText = true;
      else if (word === "u") {
        fallback = 0;
        const code = arg < 0 ? arg + 65536 : arg;
        // Chromium does not break lines at Unicode line and paragraph separators.
        if (code !== 0x2028 && code !== 0x2029)
          emit(
            (state.listText && RTF_LIST_BULLETS.get(code)) ||
              symbolCharacter(code) ||
              String.fromCharCode(code),
          );
        else if (!hidden()) {
          flush();
          startParagraph();
          if (code === 0x2028) holdLine();
          else {
            breakLine();
            resolveLines();
            endTextParagraph();
          }
        }
        fallback = state.uc;
      } else if (word === "footnote") {
        if (hidden() || openNote) state.skip = true;
        else {
          startParagraph();
          openNote = { depth: stack.length, html, breakEnd, nestedRow };
          completedLength += html.length;
          html = "";
          breakEnd = -1;
          nestedRow = undefined;
          // As in a text box, the lines of the paragraph around the note stay pending.
          state.lineStart = heldLines.length;
          state.paragraph = { inTable: false };
          state.storyInTable = false;
          state.inBodyText = false;
        }
      } else if (word === "chftn") {
        if (!hidden()) {
          startParagraph();
          html += `<sup>${openNote ? noteCount : ++noteCount}</sup>`;
        }
      } else if (!hidden() && word === "page" && !openNote) finishPage();
      else if (word === "cell" || word === "nestcell") emit("\t", state.skip);
      else if (word === "nestrow" && (!state.skip || state.nestedTableProperties)) {
        addBreak();
        nestedRow = { html, tabs: 0 };
      } else if (!state.skip && word === "row") {
        // A cell holding only a nested table ends after the nested row's break; skip its empty line.
        if (nestedRow && html.length === nestedRow.html.length + nestedRow.tabs) {
          html = nestedRow.html;
          breakEnd = html.length;
        } else addBreak();
        nestedRow = undefined;
        endParagraph();
      } else if (!hidden() && word === "line") {
        startParagraph();
        holdLine();
      } else if (!hidden() && word === "par") {
        startParagraph();
        breakLine();
        resolveLines();
        endTextParagraph();
      }
      // Writers usually end the paragraph before these breaks; a second break would add a blank line.
      // A footnote has no page of its own, so its \page is one of these breaks.
      else if (!hidden() && (word === "sect" || word === "column" || word === "page")) {
        if (html && html.length !== breakEnd) addBreak();
        endParagraph();
      } else {
        const character = RTF_CHARACTERS.get(word!);
        if (character) emit(character);
      }
    } else if (char !== "\r" && char !== "\n" && char) {
      if (fallback > 0 || state.fontTable || state.listText) {
        emitByte(char.charCodeAt(0));
        continue;
      }
      textRun.lastIndex = i;
      textRun.test(source);
      if (!hidden()) {
        startParagraph();
        encoded.set(input.subarray(i - 1, textRun.lastIndex), encodedLength);
        encodedLength += textRun.lastIndex - i + 1;
      }
      i = textRun.lastIndex;
    }
  }
  if (stack.length) throw new PreviewError({ code: "rtf-damaged" });
  flush();
  resolveLines();
  if (html || notes || !pages.length) finishPage();
  return { type: "document", navigation: "page", pages };
}
