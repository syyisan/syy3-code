// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeUtil from "node:util";
import { rtfStyleFlag, symbolGlyph, type RtfCharacterStyle } from "@t3tools/shared/rtf";
import { characterEntities } from "character-entities";
import { SaxesParser } from "saxes";
import * as Yauzl from "yauzl";

const MAX_INPUT = 16 * 1024 * 1024;
const MAX_EXPANDED = 32 * 1024 * 1024;
const MAX_OUTPUT = 1_000_000;
const CELL_START = Symbol("cell-start");
const CELL_END = Symbol("cell-end");
const EPUB_TEXT_MEDIA_TYPES = new Set(["application/xhtml+xml", "image/svg+xml"]);
type TextPart = string | typeof CELL_START | typeof CELL_END | { fallback: string };

const TRUNCATED = "\n\n[Extracted text truncated at document extraction limits.]";
// Parts the document never displays: the XHTML head, tracked deletions and moves, field codes,
// phonetic guides, paragraph properties such as tab-stop definitions, drawing anchor layout
// values and encoded field data.
const HIDDEN = new Set([
  "head",
  "script",
  "style",
  "binary-data",
  "rPh",
  "delText",
  "moveFrom",
  "instrText",
  "delInstrText",
  "tracked-changes",
  "pPr",
  "positionH",
  "positionV",
  "sizeRelH",
  "sizeRelV",
  "fldData",
  // An OpenDocument index keeps its templates beside the generated index; only the latter is content.
  "table-of-content-source",
  "illustration-index-source",
  "table-index-source",
  "object-index-source",
  "user-index-source",
  "alphabetical-index-source",
  "bibliography-source",
]);

// @effect-diagnostics-next-line extendsNativeError:off - this worker loads no Effect runtime; Truncation is a local throw sentinel.
class Truncation extends Error {}

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;
  spaceCount?: number;
  hasText?: boolean;
  hasTextChoice?: boolean;
}

// ODF 1.3 Part 3 §6.1.2: paragraph character data turns TAB, CR and LF into spaces, collapses
// space runs and trims the ends; only <text:s>, <text:tab> and <text:line-break> keep literal ones.
function collapseOdfWhitespace(paragraph: XmlNode) {
  let afterSpace = true;
  let tail: { node: XmlNode; index: number; value: string } | undefined;
  const visit = (node: XmlNode) => {
    for (const [index, child] of node.children.entries()) {
      if (typeof child !== "string") {
        if (HIDDEN.has(child.name)) continue;
        if (child.spaceCount === undefined && !["tab", "line-break", "p", "h"].includes(child.name))
          visit(child);
        else {
          afterSpace = false;
          tail = undefined;
        }
        continue;
      }
      let value = child.replaceAll(/[ \t\r\n]+/g, " ");
      if (afterSpace && value.startsWith(" ")) value = value.slice(1);
      if (value) {
        afterSpace = value.endsWith(" ");
        tail = { node, index, value };
      }
      node.children[index] = value;
    }
  };
  visit(paragraph);
  if (tail && afterSpace) tail.node.children[tail.index] = tail.value.slice(0, -1);
}

function xml(source: string, extension: string): XmlNode {
  const odf = [".odt", ".ods", ".odp"].includes(extension);
  const root: XmlNode = { name: "root", attrs: {}, children: [] };
  const stack = [root];
  let nodes = 0;
  const parser = new SaxesParser();
  if (extension === ".epub") Object.assign(parser.ENTITIES, characterEntities);
  parser.on("opentag", (tag) => {
    if (++nodes > 200_000 || stack.length > 128) throw new Truncation("XML structure limit");
    const node: XmlNode = {
      name: tag.name.split(":").at(-1)!,
      attrs: Object.fromEntries(
        Object.entries(tag.attributes).flatMap(([key, value]) => [
          [key, String(value)],
          [key.split(":").at(-1)!, String(value)],
        ]),
      ),
      children: [],
    };
    if (odf && node.name === "s") node.spaceCount = repeatCount(node.attrs.c);
    stack.at(-1)!.children.push(node);
    stack.push(node);
  });
  parser.on("closetag", () => {
    const node = stack.pop()!;
    const parent = stack.at(-1)!;
    if (odf && (node.name === "p" || node.name === "h")) collapseOdfWhitespace(node);
    if (
      (extension === ".docx" && node.name === "del") ||
      (extension === ".docx" &&
        node.name === "r" &&
        children(node)
          .flatMap((child) => (child.name === "rPr" ? children(child) : []))
          .some(
            (prop) => prop.name === "vanish" && ["true", "1", "on"].includes(prop.attrs.val ?? "1"),
          )) ||
      (odf && node.name === "annotation" && parent.name !== "semantics") ||
      (extension === ".odp" &&
        node.name === "page-thumbnail" &&
        stack.some((ancestor) => ancestor.name === "notes"))
    ) {
      parent.children.pop();
      return;
    }
    if (node.name === "Fallback" && !retainCompatibilityFallback(parent, node)) return;
    if (HIDDEN.has(node.name) || (!node.hasText && node.name !== "noBreakHyphen")) return;
    parent.hasText = true;
    if (node.name === "Choice") parent.hasTextChoice = true;
  });
  const text = (value: string) => {
    const node = stack.at(-1)!;
    node.children.push(value);
    if (value.trim() !== "") node.hasText = true;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.write(source).close();
  return root;
}

const children = (node: XmlNode | undefined) =>
  node?.children.filter((child): child is XmlNode => typeof child !== "string") ?? [];

function slideRelationshipId(slide: XmlNode, inheritedAttributes: XmlNode["attrs"]) {
  for (const [name, value] of Object.entries(slide.attrs)) {
    if (!name.endsWith(":id")) continue;
    const binding = `xmlns:${name.slice(0, -3)}`;
    const namespace = slide.attrs[binding] ?? inheritedAttributes[binding];
    if (
      namespace === "http://schemas.openxmlformats.org/officeDocument/2006/relationships" ||
      namespace === "http://purl.oclc.org/ooxml/officeDocument/relationships"
    )
      return value;
  }
  return slide.attrs["r:id"] ?? slide.attrs.id;
}

function retainCompatibilityFallback(parent: XmlNode, fallback: XmlNode): boolean {
  // Markup-compatibility fallbacks repeat their mc:Choice content, e.g. Word text boxes.
  // Keep one when no Choice carries text, such as a chart with a VML caption.
  if (parent.hasTextChoice) {
    parent.children.pop();
    return false;
  }
  if (fallback.hasText || hasInlineTab(fallback, ["tab", "ptab"])) {
    parent.children = parent.children.filter(
      (child) =>
        typeof child === "string" || child.name !== "Choice" || !hasInlineTab(child, ["ptab"]),
    );
  }
  return true;
}

function hasInlineTab(node: XmlNode, names: readonly string[]): boolean {
  return (
    !HIDDEN.has(node.name) &&
    (names.includes(node.name) || children(node).some((child) => hasInlineTab(child, names)))
  );
}
function* all(
  node: XmlNode,
  name: string | readonly string[],
  skip: readonly string[] = [],
): Generator<XmlNode, void> {
  for (const child of children(node)) {
    if (typeof name === "string" ? child.name === name : name.includes(child.name)) yield child;
    else if (!skip.includes(child.name)) yield* all(child, name, skip);
  }
}
function* text(node: XmlNode): Generator<TextPart, void> {
  if (HIDDEN.has(node.name)) return;
  // Word text boxes hold their own paragraphs inside the anchoring paragraph.
  if (node.name === "txbxContent") yield* paragraphs(node);
  else if (["tab", "ptab", "cell"].includes(node.name)) yield "\t";
  else if (["br", "line-break", "cr"].includes(node.name)) yield "\n";
  else if (node.name === "noBreakHyphen") yield "\u2011";
  else if (node.spaceCount !== undefined) {
    yield " ".repeat(Math.min(MAX_OUTPUT, node.spaceCount));
    if (node.spaceCount > MAX_OUTPUT) throw new Truncation("Space repeat limit");
  } else
    for (const child of node.children) {
      if (typeof child === "string") yield child;
      else yield* text(child);
    }
}
// SpreadsheetML `t` and `v` values are ST_Xstring: `_xHHHH_` is one UTF-16 code unit, and an
// escaped lead underscore (`_x005F_xHHHH_`) keeps the literal `_xHHHH_`. Decoded in one pass.
function* xstringText(node: XmlNode): Generator<string, void> {
  if (HIDDEN.has(node.name)) return;
  if (node.name !== "t" && node.name !== "v") {
    for (const child of children(node)) yield* xstringText(child);
    return;
  }
  yield node.children
    .filter((child) => typeof child === "string")
    .join("")
    .replaceAll(
      /_x005[Ff]_(x[\dA-Fa-f]{4}_)|_x([\dA-Fa-f]{4})_/g,
      (_, literal?: string, hex?: string) =>
        literal ? `_${literal}` : String.fromCharCode(Number.parseInt(hex!, 16)),
    );
}
// Walks the tree, not text(): nested headings in text boxes would double the work at every level.
function hasVisibleText(node: XmlNode): boolean {
  if (HIDDEN.has(node.name)) return false;
  return (
    node.name === "noBreakHyphen" ||
    node.children.some((child) =>
      typeof child === "string"
        ? /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u.test(child)
        : hasVisibleText(child),
    )
  );
}
function* paragraphs(node: XmlNode): Generator<TextPart, void> {
  if (HIDDEN.has(node.name)) return;
  for (const child of node.children) {
    if (typeof child === "string") yield child;
    else if (["br", "line-break", "cr"].includes(child.name)) yield "\n";
    else if (["tbl", "table"].includes(child.name)) yield* table(child);
    else if (["p", "h"].includes(child.name) || /^h[1-6]$/.test(child.name)) {
      const style =
        all(child, "pStyle", ["pPrChange", "txbxContent"]).next().value?.attrs.val ?? "";
      const level =
        child.name === "h"
          ? Number(child.attrs["outline-level"]) || 1
          : /^h[1-6]$/.test(child.name)
            ? Number(child.name[1])
            : Number(style.match(/^Heading([1-6])$/i)?.[1]) || 0;
      if (level && hasVisibleText(child)) yield `${"#".repeat(Math.min(6, level))} `;
      yield* text(child);
      yield "\n";
    } else {
      yield* paragraphs(child);
      if (["li", "div", "section"].includes(child.name)) yield "\n";
    }
  }
}
// A notes page also holds the slide image, slide number, date, header and footer placeholders.
const NOTES_PAGE_PLACEHOLDERS = new Set(["sldImg", "sldNum", "dt", "hdr", "ftr"]);
const isNotesPagePlaceholder = (node: XmlNode) =>
  node.name === "sp" && NOTES_PAGE_PLACEHOLDERS.has(all(node, "ph").next().value?.attrs.type ?? "");
function withoutNotesPagePlaceholders(node: XmlNode): XmlNode {
  return {
    ...node,
    children: node.children
      .filter((child) => typeof child === "string" || !isNotesPagePlaceholder(child))
      .map((child) => (typeof child === "string" ? child : withoutNotesPagePlaceholders(child))),
  };
}
function* inCell(parts: Iterable<TextPart>): Generator<TextPart, void> {
  yield CELL_START;
  yield* parts;
  yield CELL_END;
}
function repeatCount(value: string | undefined): number {
  if (value === undefined) return 1;
  if (!/^[0-9]+$/.test(value) || Number(value) < 1) throw new Error("Invalid repeat count");
  return Number(value);
}
function odfValue(cell: XmlNode): string {
  const type = cell.attrs["office:value-type"] ?? cell.attrs["value-type"];
  const attr = (name: string) => cell.attrs[`office:${name}`] ?? cell.attrs[name] ?? "";
  switch (type) {
    case "void":
      return "";
    case "string":
      return attr("string-value");
    case "boolean":
      return attr("boolean-value");
    case "date":
      return attr("date-value");
    case "time":
      return attr("time-value");
    case "currency":
      return attr("value").trim() ? `${attr("value")} ${attr("currency")}`.trim() : "";
    case "percentage":
      return attr("value").trim() ? `${attr("value")} [ODF value-type=percentage]` : "";
    default:
      return attr("value");
  }
}
const covered = (cell: XmlNode) => cell.name === "covered-table-cell";
function hasCellText(cell: XmlNode): boolean {
  if (covered(cell)) return false;
  if (odfValue(cell).trim() || cell.name === "noBreakHyphen") return true;
  // Space markers can have enormous repeat counts; emptiness never requires expanding them.
  if (HIDDEN.has(cell.name) || cell.spaceCount !== undefined) return false;
  return cell.children.some((child) =>
    typeof child === "string" ? !!child.trim() : hasCellText(child),
  );
}
function* table(node: XmlNode): Generator<TextPart, void> {
  let rowCount = 0;
  for (const row of all(node, ["tr", "table-row"])) {
    // Word nests a cell inside w:sdt when a content control wraps the whole cell.
    const cells = [...all(row, ["tc", "table-cell", "covered-table-cell", "td", "th"])];
    // ODS writers pad sheets with repeated empty rows and trailing cells.
    while (cells.length && !hasCellText(cells.at(-1)!)) cells.pop();
    if (!cells.length) continue;
    const repeat = repeatCount(row.attrs["number-rows-repeated"]);
    for (let index = 0; index < repeat; index++) {
      if (++rowCount > 10_000) throw new Truncation("Row limit");
      let column = 0;
      for (const cell of cells) {
        const count = repeatCount(cell.attrs["number-columns-repeated"]);
        for (let i = 0; i < count; i++) {
          if (column >= 512) throw new Truncation("Column limit");
          if (column++) yield "\t";
          // LibreOffice hides the contents a merge covers; the cell still holds its column.
          if (covered(cell)) continue;
          yield CELL_START;
          yield* paragraphs(cell);
          yield { fallback: odfValue(cell) };
          yield CELL_END;
        }
      }
      yield "\n";
    }
  }
}

async function readArchiveParts(zip: Yauzl.ZipFile, extension: string) {
  if (zip.entryCount > 2048) throw new Truncation("Archive limit");
  const files = new Map<string, string>();
  const otherEntries = new Map<string, Yauzl.Entry>();
  let expanded = 0;
  const load = async (entry: Yauzl.Entry) => {
    if (entry.uncompressedSize > Math.max(1024, entry.compressedSize * 200))
      throw new Truncation("Archive limit");
    expanded += entry.uncompressedSize;
    if (expanded > MAX_EXPANDED) throw new Truncation("Expanded byte limit");
    const data = await NodeStreamConsumers.buffer(await zip.openReadStreamPromise(entry));
    // XML's BOM and initial '<' bytes distinguish both UTF-16 byte orders.
    const encoding =
      (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0x3c && data[1] === 0)
        ? "utf-16le"
        : (data[0] === 0xfe && data[1] === 0xff) || (data[0] === 0 && data[1] === 0x3c)
          ? "utf-16be"
          : "utf-8";
    files.set(entry.fileName, new TextDecoder(encoding).decode(data));
  };
  for await (const entry of zip.eachEntry()) {
    if (entry.generalPurposeBitFlag & 1) throw new Error("Encrypted archive");
    if (/\.(xml|rels|xhtml|xht|html|htm|opf|svg)$/i.test(entry.fileName)) await load(entry);
    else if (extension === ".epub") otherEntries.set(entry.fileName, entry);
  }
  return {
    files,
    async loadEpubTextPart(name: string) {
      const entry = otherEntries.get(name);
      if (entry) {
        await load(entry);
        otherEntries.delete(name);
      }
    },
  };
}

const NOTEBOOK_CELL_TYPES = ["code", "markdown", "raw"];

// Agents read this text. Keep its redraw rules independent of the notebook preview.
function lastFrame(line: string): string {
  let row = "";
  for (const frame of line.split("\r").reverse())
    // A cut through a surrogate pair blanks the glyph's other half, as a terminal does.
    if (frame.length > row.length) row += frame.slice(row.length).replace(/^[\udc00-\udfff]/u, " ");
  return row;
}

function collapseRedraws(text: string): string {
  return /\r(?!\n)/.test(text)
    ? text.replaceAll("\r\n", "\n").split("\n").map(lastFrame).join("\n")
    : text;
}

function* notebook(source: string): Generator<string, void> {
  const book: unknown = JSON.parse(source);
  if (!book || typeof book !== "object" || !("cells" in book) || !Array.isArray(book.cells))
    throw new Error("Invalid notebook");
  function* lines(value: unknown): Generator<string, void> {
    if (typeof value === "string") yield value;
    else if (Array.isArray(value))
      for (const line of value) {
        if (typeof line === "string") yield line;
      }
  }
  function outputText(value: unknown, stream = false): string {
    // Notebook fragments can split a terminal escape sequence or a CRLF pair.
    const plain = NodeUtil.stripVTControlCharacters([...lines(value)].join(""));
    return stream ? collapseRedraws(plain) : plain;
  }
  for (const [index, cell] of book.cells.entries()) {
    if (index >= 10_000) throw new Truncation("Notebook cell limit");
    if (!cell || typeof cell !== "object") continue;
    const cellType = "cell_type" in cell ? cell.cell_type : undefined;
    const kind = NOTEBOOK_CELL_TYPES.find((type) => type === cellType) ?? "markdown";
    yield `## Cell ${index + 1} (${kind})\n`;
    if ("source" in cell) yield* lines(cell.source);
    if ("outputs" in cell && Array.isArray(cell.outputs)) {
      yield "\nOutput:\n";
      for (const output of cell.outputs) {
        if (!output || typeof output !== "object") continue;
        if ("text" in output)
          yield outputText(output.text, "output_type" in output && output.output_type === "stream");
        else if (
          "data" in output &&
          output.data &&
          typeof output.data === "object" &&
          "text/plain" in output.data
        )
          yield outputText(output.data["text/plain"]);
        else if ("output_type" in output && output.output_type === "error") {
          if ("ename" in output) yield* lines(output.ename);
          if ("evalue" in output) {
            yield ": ";
            yield* lines(output.evalue);
          }
          yield "\n";
          if ("traceback" in output)
            for (const line of lines(output.traceback)) {
              yield NodeUtil.stripVTControlCharacters(line);
              yield "\n";
            }
        }
        yield "\n";
      }
    }
    yield "\n\n";
  }
}

const FONT_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [77, "macintosh"],
  [128, "shift_jis"],
  [129, "euc-kr"],
  [134, "gbk"],
  [136, "big5"],
  [161, "windows-1253"],
  [162, "windows-1254"],
  [163, "windows-1258"],
  [177, "windows-1255"],
  [178, "windows-1256"],
  [186, "windows-1257"],
  [204, "windows-1251"],
  [222, "windows-874"],
  [238, "windows-1250"],
  [255, "ibm866"],
]);

const RTF_CODE_PAGES = new Map([
  [0, "windows-1252"],
  [866, "ibm866"],
  [874, "windows-874"],
  [932, "shift_jis"],
  [936, "gbk"],
  [949, "euc-kr"],
  [950, "big5"],
  [10000, "macintosh"],
  [65001, "utf-8"],
]);

type RtfDecoder = { readonly decode: (bytes: Uint8Array) => string };

// TextDecoder has no IBM437 or IBM850 label. Bytes below 0x80 are ASCII in both;
// the upper halves come from unicode.org/Public/MAPPINGS/VENDORS/MICSFT/PC/.
const DOS_US =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»" +
  "░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧" +
  "╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩" +
  "≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const DOS_MULTILINGUAL =
  "ÇüéâäàåçêëèïîìÄÅ" +
  "ÉæÆôöòûùÿÖÜø£Ø×ƒ" +
  "áíóúñÑªº¿®¬½¼¡«»" +
  "░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐" +
  "└┴┬├─┼ãÃ╚╔╩╦╠═╬¤" +
  "ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀" +
  "ÓßÔÒõÕµþÞÚÛÙýÝ¯´" +
  "\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0";

function dosRtfDecoder(high: string): RtfDecoder {
  return {
    decode: (bytes) => {
      let text = "";
      for (const byte of bytes)
        text += byte < 0x80 ? String.fromCharCode(byte) : high.charAt(byte - 0x80);
      return text;
    },
  };
}
const dosUsDecoder = dosRtfDecoder(DOS_US);
const dosMultilingualDecoder = dosRtfDecoder(DOS_MULTILINGUAL);

function rtfCodePageDecoder(value: number): RtfDecoder | undefined {
  if (value === 437) return dosUsDecoder;
  if (value === 850) return dosMultilingualDecoder;
  const label =
    RTF_CODE_PAGES.get(value) ?? (value >= 1250 && value <= 1258 ? `windows-${value}` : undefined);
  return label ? new TextDecoder(label) : undefined;
}

// \pmartabq* and \pindtabq* are Word's margin- and indent-relative position tabs.
const RTF_TAB = /^(?:tab|p(?:mar|ind)tabq[lcr])$/;

function* rtf(source: string): Generator<string, void> {
  if (!source.startsWith("{\\rtf")) throw new Error("Invalid RTF document");
  let state = {
    skip: false,
    deleted: undefined as boolean | undefined,
    hiddenText: undefined as boolean | undefined,
    styleHidden: false,
    styleDeleted: false,
    inheritedHidden: false,
    inheritedDeleted: false,
    uc: 1,
    font: 0,
    fontTable: false,
    fontFile: false,
    stylesheet: false,
    definedStyle: undefined as RtfCharacterStyle | undefined,
    decoder: new TextDecoder("windows-1252") as RtfDecoder,
  };
  const stack: Array<typeof state> = [];
  // A font's \cpg, else its \fcharset, not the document code page, encodes the bytes written in
  // that font. A \cpg inside \fontfile encodes the font's file name instead.
  const fonts = new Map<number, RtfDecoder>();
  // LibreOffice writes Symbol-font text as U+F020 to U+F0FF, as Word and Writer store it.
  const symbolFonts = new Set<number>();
  const characterStyles = new Map<number, RtfCharacterStyle>();
  const characterStyle = /\*[\r\n]*\\cs-?\d/y;
  // Read ordinary printable ASCII as one span, but leave RTF syntax and encoded bytes
  // to the decoder. A multibyte code page may use an ASCII byte as its trailing byte.
  const plainAscii = /[\u0020-\u005b\u005d-\u007a|~]+/y;
  const hiddenRun = /[^\\{}]+/y;
  let defaultFont = 0;
  const decoder = () => fonts.get(state.font) ?? state.decoder;
  const hidden = () =>
    state.skip || (state.deleted ?? state.styleDeleted) || (state.hiddenText ?? state.styleHidden);
  let encoded: Uint8Array | undefined;
  let encodedLength = 0;
  function* flushBytes(): Generator<string, void> {
    if (!encodedLength) return;
    const chunk = encoded!.subarray(0, encodedLength);
    encodedLength = 0;
    yield decoder().decode(chunk);
  }
  function* emitByte(byte: number): Generator<string, void> {
    // No supported multibyte code page uses bytes below 0x30 as trail bytes.
    if ((!encodedLength && byte < 128) || (encodedLength && byte < 0x30)) {
      yield* flushBytes();
      yield String.fromCharCode(byte);
      return;
    }
    encoded ??= new Uint8Array(Math.min(source.length, MAX_OUTPUT * 3 + 4));
    if (encodedLength === encoded.length) yield* flushBytes();
    encoded[encodedLength++] = byte;
  }
  const symbols = new Map([
    ["endash", "–"],
    ["emdash", characterEntities.mdash],
    ["enspace", "\u2002"],
    ["emspace", "\u2003"],
    ["qmspace", "\u2005"],
    ["lquote", "‘"],
    ["rquote", "’"],
    ["ldblquote", "“"],
    ["rdblquote", "”"],
    ["bullet", "•"],
    ["zwj", "\u200d"],
    ["zwnj", "\u200c"],
    ["ltrmark", "\u200e"],
    ["rtlmark", "\u200f"],
    ["~", "\u00a0"],
    ["_", "\u2011"],
    ["-", ""],
  ]);
  let fallback = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === "{" || char === "}") {
      yield* flushBytes();
      fallback = 0;
    }
    if (char === "{") {
      stack.push({ ...state });
      state.definedStyle = undefined;
      state.inheritedHidden = state.styleHidden;
      state.inheritedDeleted = state.styleDeleted;
      if (stack.length > 128) throw new Truncation("RTF depth limit");
    } else if (char === "}") state = stack.pop() ?? state;
    else if (char === "\\") {
      const rest = source.slice(i + 1, i + 80);
      const hex = /^'([0-9a-f]{2})/i.exec(rest);
      const word = /^([a-z]+)(-?\d+)? ?/i.exec(rest);
      if (hex) {
        if (fallback) fallback--;
        else if (!hidden()) yield* emitByte(Number.parseInt(hex[1]!, 16));
        i += 3;
      } else if (word) {
        i += word[0].length;
        const control = word[1]!;
        const value = Number(word[2]);
        if (control === "bin") {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("Invalid RTF binary length");
          i += value;
        }
        if (fallback) {
          fallback--;
          continue;
        }
        yield* flushBytes();
        if (
          [
            "fonttbl",
            "colortbl",
            "stylesheet",
            "info",
            "pict",
            "object",
            "fldinst",
            "header",
            "headerf",
            "headerl",
            "headerr",
            "footer",
            "footerf",
            "footerl",
            "footerr",
          ].includes(control)
        )
          state.skip = true;
        if (control === "stylesheet") state.stylesheet = true;
        else if (control === "cs" && Number.isSafeInteger(value)) {
          if (state.stylesheet) {
            state.definedStyle = {};
            characterStyles.set(value, state.definedStyle);
          } else {
            state.styleHidden =
              rtfStyleFlag(characterStyles, value, "hiddenText") ?? state.inheritedHidden;
            state.styleDeleted =
              rtfStyleFlag(characterStyles, value, "deleted") ?? state.inheritedDeleted;
          }
        } else if (state.definedStyle && control === "sbasedon" && Number.isSafeInteger(value))
          state.definedStyle.basedOn = value;
        if (control === "fonttbl") state.fontTable = true;
        else if (control === "fontfile") state.fontFile = true;
        else if (control === "deff") state.font = defaultFont = value;
        else if (control === "f") {
          state.font = value;
          if (state.fontTable) {
            fonts.delete(value);
            // The entry's name is its own text before ";", outside groups such as {\*\panose}.
            const entry = /^(?:\{[^{}]*\}|[^{};])*;/.exec(source.slice(i + 1, i + 400))?.[0] ?? "";
            const name = entry.replaceAll(/\{[^{}]*\}|\\[a-z]+-?\d* ?/gi, "").trim();
            if (name.toLowerCase() === "symbol;") symbolFonts.add(value);
            else symbolFonts.delete(value);
          }
        } else if (control === "fcharset" && state.fontTable) {
          const codePage = FONT_CODE_PAGES.get(value);
          if (value === 1) fonts.delete(state.font);
          else if (codePage) fonts.set(state.font, new TextDecoder(codePage));
        } else if (control === "cpg" && state.fontTable && !state.fontFile) {
          const codePage = rtfCodePageDecoder(value);
          if (codePage) fonts.set(state.font, codePage);
        }
        const visibility = state.definedStyle ?? state;
        if (control === "deleted") visibility.deleted = value !== 0;
        else if (control === "v") visibility.hiddenText = value !== 0;
        else if (control === "plain") {
          if (state.definedStyle) {
            state.definedStyle.deleted = false;
            state.definedStyle.hiddenText = false;
          }
          state.deleted = state.hiddenText = undefined;
          state.styleDeleted = state.inheritedDeleted = false;
          state.styleHidden = state.inheritedHidden = false;
          state.font = defaultFont;
        }
        if (control === "mac") state.decoder = new TextDecoder("macintosh");
        else if (control === "pc") state.decoder = dosUsDecoder;
        else if (control === "pca") state.decoder = dosMultilingualDecoder;
        else if (control === "ansicpg") {
          const documentDecoder = rtfCodePageDecoder(value);
          if (!documentDecoder) throw new Error("Unsupported RTF code page");
          state.decoder = documentDecoder;
        } else if (control === "uc") {
          if (!Number.isSafeInteger(value) || value < 0)
            throw new Error("Invalid RTF fallback count");
          state.uc = value;
        } else if (control === "u") {
          const code = value < 0 ? value + 65536 : value;
          const glyph = symbolFonts.has(state.font) && symbolGlyph(code);
          if (!hidden()) yield glyph || String.fromCharCode(code);
          fallback = state.uc;
        } else if (!hidden() && ["par", "line", "sect", "page", "column"].includes(control))
          yield "\n";
        else if (!hidden() && RTF_TAB.test(control)) yield "\t";
        // Table structure survives tracked deletions; only the deleted cell text is dropped.
        else if (!state.skip && control === "row") yield "\n";
        else if (!state.skip && control === "cell") yield "\t";
        else if (!hidden() && symbols.has(control)) yield symbols.get(control)!;
      } else {
        i++;
        if (fallback) fallback--;
        else if (!hidden() && ["\\", "{", "}"].includes(rest[0]!))
          yield* emitByte(rest[0]!.charCodeAt(0));
        else {
          yield* flushBytes();
          // OpenOffice stars character styles in body runs; their text stays.
          characterStyle.lastIndex = i;
          if (rest[0] === "*" && !characterStyle.test(source)) state.skip = true;
          // A backslash before a line break is \par; TextEdit ends paragraphs this way.
          else if (!hidden() && (rest[0] === "\n" || rest[0] === "\r")) yield "\n";
          else if (!hidden() && symbols.has(rest[0]!)) yield symbols.get(rest[0]!)!;
        }
      }
    } else if (char !== "\n" && char !== "\r") {
      if (fallback) fallback--;
      else if (!hidden()) {
        plainAscii.lastIndex = i;
        const run = encodedLength ? null : plainAscii.exec(source);
        if (run) {
          yield run[0];
          i = plainAscii.lastIndex - 1;
        } else yield* emitByte(char.charCodeAt(0));
      } else {
        hiddenRun.lastIndex = i;
        if (hiddenRun.test(source)) i = hiddenRun.lastIndex - 1;
      }
    }
  }
  yield* flushBytes();
}

async function* document(path: string, extension: string): AsyncGenerator<TextPart, void> {
  if ((await NodeFSP.stat(path)).size > MAX_INPUT) throw new Truncation("Input byte limit");
  if (extension === ".ipynb") {
    yield* notebook(await NodeFSP.readFile(path, "utf8"));
    return;
  }
  if (extension === ".rtf") {
    yield* rtf((await NodeFSP.readFile(path)).toString("latin1"));
    return;
  }
  const zip = await Yauzl.openPromise(path, {
    autoClose: false,
    validateEntrySizes: true,
    strictFileNames: true,
  });
  try {
    const { files, loadEpubTextPart } = await readArchiveParts(zip, extension);
    // OPC part names compare case-insensitively for ASCII letters; exact names win.
    const foldAscii = (name: string) => name.replaceAll(/[A-Z]/gu, (char) => char.toLowerCase());
    const folded = new Map<string, string>();
    for (const name of files.keys())
      if (!folded.has(foldAscii(name))) folded.set(foldAscii(name), name);
    const part = (name: string) => (files.has(name) ? name : (folded.get(foldAscii(name)) ?? name));
    const has = (name: string) => files.has(part(name));
    const notes: string[] = [];
    const skip = (name: string) =>
      notes.push(`\n[Skipped document part: ${name} (missing or invalid XML).]\n`);
    const read = (name: string): XmlNode => {
      try {
        const data = files.get(part(name));
        if (!data) throw new Error("Missing document part");
        return xml(data, extension);
      } catch (error) {
        if (error instanceof Truncation) throw error;
        skip(name);
        return { name: "root", attrs: {}, children: [] };
      }
    };
    const partRels = (name: string) =>
      NodePath.posix.join(
        NodePath.posix.dirname(name),
        "_rels",
        `${NodePath.posix.basename(name)}.rels`,
      );
    const relations = (name: string) =>
      new Map(
        [...all(read(name), "Relationship")]
          .filter((rel) => rel.attrs.TargetMode !== "External")
          .map((rel) => [rel.attrs.Id, rel.attrs]),
      );
    // The package relationship names the main part; Word for the web saves word/document2.xml.
    const mainPart = (fallback: string) => {
      const target = has("_rels/.rels")
        ? [...all(read("_rels/.rels"), "Relationship")].find(
            (rel) =>
              rel.attrs.Type?.endsWith("/officeDocument") && rel.attrs.TargetMode !== "External",
          )?.attrs.Target
        : undefined;
      const main = target && NodePath.posix.normalize(target).replace(/^\//, "");
      return main && has(main) ? main : fallback;
    };
    if (extension === ".docx") {
      yield* paragraphs(read(mainPart("word/document.xml")));
    } else if ([".odt", ".ods", ".odp"].includes(extension)) {
      const content = read("content.xml");
      if (extension === ".odt") yield* paragraphs(content);
      else {
        let index = 0;
        for (const part of all(content, extension === ".ods" ? "table" : "page")) {
          yield extension === ".ods"
            ? `\n\n## Sheet: ${part.attrs.name ?? "Untitled"}\n`
            : `\n\n## Slide ${++index}\n`;
          if (extension === ".ods") {
            yield* table(part);
            continue;
          }
          const notes = children(part).find((child) => child.name === "notes");
          yield* paragraphs({
            ...part,
            children: part.children.filter((child) => child !== notes),
          });
          if (notes && hasCellText(notes)) {
            yield "\nNotes:\n";
            yield* paragraphs(notes);
          }
        }
      }
    } else if (extension === ".xlsx") {
      const workbookPath = mainPart("xl/workbook.xml");
      const workbookDir = NodePath.posix.dirname(workbookPath);
      const resolveWorkbookPart = (target: string) =>
        NodePath.posix.resolve(`/${workbookDir}`, target).slice(1);
      const workbook = read(workbookPath);
      const rels = relations(partRels(workbookPath));
      const workbookRelations = [...rels.values()];
      const workbookPartPath = (part: string) => {
        const target = workbookRelations.find((rel) => rel.Type?.endsWith(`/${part}`))?.Target;
        return resolveWorkbookPart(target || `${part}.xml`);
      };
      const dateSystem = ["1", "true"].includes(
        all(workbook, "workbookPr").next().value?.attrs.date1904 ?? "",
      )
        ? "1904"
        : "1900";
      const stylesPath = workbookPartPath("styles");
      const styles = has(stylesPath) ? read(stylesPath) : undefined;
      const customFormats = new Map(
        styles
          ? [...all(styles, "numFmt")].map((node) => [node.attrs.numFmtId, node.attrs.formatCode])
          : [],
      );
      const cellFormats = styles ? all(styles, "cellXfs").next().value : undefined;
      const formats = cellFormats ? children(cellFormats) : [];
      const sharedPath = workbookPartPath("sharedStrings");
      const strings = has(sharedPath) ? [...all(read(sharedPath), "si")] : [];
      const populatedStrings = strings.map(hasCellText);
      for (const sheet of all(workbook, "sheet")) {
        yield `\n## Sheet: ${sheet.attrs.name}\n`;
        const target = rels.get(sheet.attrs["r:id"] ?? sheet.attrs.id)?.Target;
        if (!target) {
          skip(`sheet relationship ${sheet.attrs.name}`);
          continue;
        }
        const name = resolveWorkbookPart(target);
        const populated = (cell: XmlNode) => {
          const value = all(cell, "v").next().value;
          if (cell.attrs.t === "s") {
            const raw = value?.children.find((child) => typeof child === "string")?.trim();
            return !!raw && !!populatedStrings[Number(raw)];
          }
          if (cell.attrs.t === "inlineStr") return hasCellText(cell);
          if (value && hasCellText(value)) return true;
          for (const formula of all(cell, "f")) if (hasCellText(formula)) return true;
          return false;
        };
        let rowCount = 0;
        for (const row of all(read(name), "row")) {
          const cells: Array<XmlNode | undefined> = [];
          let nextColumn = 0;
          let columnsTruncated = false;
          for (const cell of children(row).filter((node) => node.name === "c")) {
            const letters = cell.attrs.r?.match(/^[A-Z]+/)?.[0];
            const column = letters
              ? [...letters].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1
              : nextColumn;
            nextColumn = column + 1;
            if (!populated(cell)) continue;
            if (column >= 512) {
              columnsTruncated = true;
              continue;
            }
            cells[column] = cell;
          }
          if (!cells.length && !columnsTruncated) continue;
          if (++rowCount > 10_000) throw new Truncation("Row limit");
          for (const [column, cell] of cells.entries()) {
            if (column) yield "\t";
            if (!cell) continue;
            const value = all(cell, "v").next().value;
            const raw = value?.children.find((child) => typeof child === "string") ?? "";
            if (cell.attrs.t === "s") {
              const shared = strings[Number(raw)];
              if (shared) yield* inCell(xstringText(shared));
            } else if (cell.attrs.t === "inlineStr") yield* inCell(xstringText(cell));
            else if (cell.attrs.t === "b" && (raw.trim() === "0" || raw.trim() === "1"))
              yield* inCell([raw.trim() === "1" ? "true" : "false"]);
            else {
              if (value && hasCellText(value)) yield* inCell(xstringText(value));
              else for (const formula of all(cell, "f")) yield* inCell(text(formula));
              const formatId = formats[Number(cell.attrs.s ?? 0)]?.attrs.numFmtId;
              const format = formatId ? customFormats.get(formatId) : undefined;
              if (
                (cell.attrs.t === undefined || cell.attrs.t === "n") &&
                raw.trim() &&
                formatId &&
                formatId !== "0"
              )
                yield ` [Excel numFmtId=${formatId}${format ? `; format=${format}` : ""}; date system ${dateSystem}]`;
            }
          }
          yield "\n";
          if (columnsTruncated) throw new Truncation("Column limit");
        }
      }
    } else if (extension === ".pptx") {
      const presentationPath = mainPart("ppt/presentation.xml");
      const presentationDir = NodePath.posix.dirname(presentationPath);
      const rels = relations(partRels(presentationPath));
      const [presentation] = children(read(presentationPath));
      const slideList = children(presentation).find((node) => node.name === "sldIdLst");
      const inheritedAttributes = { ...presentation?.attrs, ...slideList?.attrs };
      let index = 0;
      for (const slide of children(slideList).filter((node) => node.name === "sldId")) {
        yield `\n\n## Slide ${++index}\n`;
        const target = rels.get(slideRelationshipId(slide, inheritedAttributes))?.Target;
        if (!target) {
          skip(`slide relationship ${index}`);
          continue;
        }
        const name = NodePath.posix.resolve(`/${presentationDir}`, target).slice(1);
        yield* paragraphs(read(name));
        const slideRels = partRels(name);
        if (!has(slideRels)) continue;
        for (const rel of all(read(slideRels), "Relationship")) {
          const target = rel.attrs.Target;
          if (
            !rel.attrs.Type?.endsWith("/notesSlide") ||
            rel.attrs.TargetMode === "External" ||
            !target
          )
            continue;
          const notesPage = withoutNotesPagePlaceholders(
            read(
              target.startsWith("/")
                ? target.slice(1)
                : NodePath.posix.join(NodePath.posix.dirname(name), target),
            ),
          );
          if (!hasCellText(notesPage)) continue;
          yield "Notes:\n";
          yield* paragraphs(notesPage);
        }
      }
    } else if (extension === ".epub") {
      let rootfile = all(read("META-INF/container.xml"), "rootfile").next().value?.attrs[
        "full-path"
      ];
      if (!rootfile) {
        if (!notes.length) skip("EPUB package");
        yield* notes;
        return;
      }
      try {
        const decoded = decodeURIComponent(rootfile);
        if (files.has(decoded)) rootfile = decoded;
      } catch {}
      const packageXml = read(rootfile);
      const items = new Map(
        [...all(packageXml, "item")].flatMap((item) => {
          const id = item.attrs.id?.trim();
          return id ? [[id, item.attrs] as const] : [];
        }),
      );
      let index = 0;
      for (const item of all(packageXml, "itemref")) {
        yield `\n\n## Chapter ${++index}\n`;
        let source = items.get(item.attrs.idref?.trim() ?? "");
        const seen = new Set<string>();
        let isTextDocument = false;
        while (source) {
          const mime = source["media-type"]?.trim().toLowerCase();
          isTextDocument = EPUB_TEXT_MEDIA_TYPES.has(mime ?? "");
          const fallback = source.fallback?.trim();
          if (!fallback || (source.href && (!mime || isTextDocument))) break;
          if (seen.has(fallback)) {
            source = undefined;
            break;
          }
          seen.add(fallback);
          source = items.get(fallback);
        }
        const href = source?.href?.trim();
        if (!href) {
          skip(`chapter ${index}`);
          continue;
        }
        let decoded: string;
        try {
          decoded = decodeURIComponent(href.split(/[?#]/, 1)[0]!);
        } catch {
          skip(`chapter ${index}`);
          continue;
        }
        const name = NodePath.posix.normalize(
          NodePath.posix.join(NodePath.posix.dirname(rootfile), decoded),
        );
        if (isTextDocument) await loadEpubTextPart(name);
        yield* paragraphs(read(name));
      }
    } else throw new Error("Unsupported document");
    yield* notes;
  } finally {
    zip.close();
  }
}

export async function extractDocumentText(path: string, extension: string): Promise<string> {
  let result = "";
  let remaining = MAX_OUTPUT;
  let cellDepth = 0;
  let started = false;
  let space = false;
  let truncated = false;
  try {
    // Charge raw text before normalization so repeated whitespace also exhausts the budget.
    for await (const part of document(path, extension)) {
      if (part === CELL_START) {
        if (cellDepth++ === 0) {
          started = false;
          space = false;
        } else if (started) space = true;
        continue;
      }
      if (part === CELL_END) {
        cellDepth--;
        if (cellDepth > 0 && started) space = true;
        continue;
      }
      if (typeof part !== "string" && started) continue;
      const raw = typeof part === "string" ? part : part.fallback;
      let value = raw.slice(0, remaining).replaceAll("\0", "");
      remaining -= Math.min(raw.length, remaining);
      if (cellDepth) {
        value = value.replaceAll(/\s+/g, " ");
        const trimmed = value.trim();
        if (trimmed) {
          result += (started && (space || value.startsWith(" ")) ? " " : "") + trimmed;
          started = true;
        }
        space = value.endsWith(" ") || (!value && space);
      } else result += value;
      if (remaining === 0) throw new Truncation("Output budget");
    }
  } catch (error) {
    if (!(error instanceof Truncation)) throw error;
    truncated = true;
  }
  result = result.replaceAll(/\n(?:[ \t]*\n){2,}/g, "\n\n").trim();
  if (!result && !truncated) throw new Error("No text extracted");
  return truncated ? result.replace(/[\uD800-\uDBFF]$/, "").trimEnd() + TRUNCATED : result;
}
