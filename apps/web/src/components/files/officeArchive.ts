import { boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import JSZip from "jszip";
import { checkZipDirectory } from "@t3tools/client-runtime/zip/directory";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { SaxesParser } from "saxes";
import {
  JAPANESE_BUILT_IN_FORMATS,
  japaneseDateFormat,
  type JapaneseDateFormat,
} from "./office/japanese-dates";
import { externalUrl } from "./office/links";

import {
  OFFICE_PREVIEW_MAX_BYTES,
  OFFICE_PREVIEW_MAX_COLUMNS,
  OFFICE_PREVIEW_MAX_ROWS,
  type OfficeWorkerRequest,
} from "./officePreviewProtocol";
import { PreviewError } from "./previewFailure";

// Word limits, measured against the @betteroffice/docx engine, which lays out in its own worker.
export const WORD_LIMITS = {
  /** document.xml read and kept, about 700 pages of prose; the engine opens it in about 1 s. */
  bodyBytes: 4 * 1024 * 1024,
  bodyElements: 50_000,
  bodyTags: 1_000_000,
  /** A table is laid out in one go: 100,000 tags is a 4,000-row table, about 2 s. */
  elementTags: 100_000,
  /** Line breaking grows with the square of a paragraph's text: 40K characters take about 2 s. */
  paragraphText: 128 * 1024,
  styles: 8_192,
  styleBytes: 16 * 1024 * 1024,
  styleUnits: 400_000,
  styleVisits: 131_072,
  stylePropertyVisits: 2_000_000,
  numberingReferences: 20_000,
  numberingBytes: 32 * 1024 * 1024,
  numberingMarkup: 400_000,
  auxiliaryPartBytes: 8 * 1024 * 1024,
  auxiliaryMarkup: 1_000_000,
  /** Body, styles, lists and notes, with headers and footers counted once per page. */
  expandedBytes: 64 * 1024 * 1024,
  expandedMarkup: 4_000_000,
};

function xmlParser() {
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw new PreviewError({ code: "office-xml-declarations" });
  });
  return parser;
}

export function officeXmlDecoder(bytes: Uint8Array) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0))
    return new TextDecoder("utf-16le");
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c))
    return new TextDecoder("utf-16be");
  const declaration = new TextDecoder().decode(bytes.subarray(0, 256));
  return new TextDecoder(/^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(declaration)?.[1]);
}

function officeXml(bytes: Uint8Array) {
  // Repacked XML is UTF-8, regardless of the source part's encoding.
  return officeXmlDecoder(bytes)
    .decode(bytes)
    .replace(/^(<\?xml\s[^?]*\bencoding\s*=\s*)["'][^"']+["']/i, '$1"UTF-8"');
}

// Section properties terminate the section they describe, so the kept prefix
// may depend on a paragraph or body section beyond the retained input window.
function wordSections() {
  const parser = xmlParser();
  const names: string[] = [];
  const namespaceScopes: Record<string, string>[] = [];
  const sections: { end: number; xml: string; body: boolean }[] = [];
  let window = "";
  let offset = 0;
  let capture: {
    start: number;
    insert: number;
    namespaces: string;
    body: boolean;
    depth: number;
  } | null = null;
  let bytes = 0;
  let tags = 0;
  let nextParagraph = false;
  let paragraphSection = false;
  const escape = (value: string) =>
    value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  parser.on("opentag", (tag) => {
    names.push(tag.local);
    namespaceScopes.push(tag.ns);
    if (names.length > 64) throw new PreviewError({ code: "word-xml-nesting" });
    const body = names.length === 3 && names[1] === "body";
    if (
      tag.local === "sectPr" &&
      tag.uri === "http://schemas.openxmlformats.org/wordprocessingml/2006/main" &&
      (body || (names.length === 5 && names[2] === "p" && names[3] === "pPr" && !nextParagraph))
    ) {
      let namespaces = "";
      const scope = Object.assign({}, ...namespaceScopes) as Record<string, string>;
      for (const prefix in scope) {
        const name = prefix ? `xmlns:${prefix}` : "xmlns";
        if (prefix !== "xml" && !tag.attributes[name])
          namespaces += ` ${name}="${escape(scope[prefix]!)}"`;
      }
      const start = window.lastIndexOf("<", parser.position - offset - 1);
      if (start < 0) throw new PreviewError({ code: "word-section-markup" });
      capture = {
        start: start + offset,
        insert: parser.position - (tag.isSelfClosing ? 2 : 1),
        namespaces,
        body,
        depth: names.length,
      };
    }
    if (capture && ++tags > 2_000) throw new PreviewError({ code: "word-limited-section-markup" });
  });
  parser.on("closetag", (tag) => {
    if (capture && tag.local === "sectPr" && names.length === capture.depth) {
      const xml =
        window.slice(capture.start - offset, capture.insert - offset) +
        capture.namespaces +
        window.slice(capture.insert - offset, parser.position - offset);
      bytes += xml.length;
      if (bytes > 128 * 1024) throw new PreviewError({ code: "word-limited-section-markup" });
      sections.push({ end: parser.position, xml, body: capture.body });
      paragraphSection = !capture.body;
      if (!capture.body && parser.position > 4 * 1024 * 1024) nextParagraph = true;
      capture = null;
    }
    if (names.length === 3 && tag.local === "p" && paragraphSection) {
      sections[sections.length - 1]!.end = parser.position;
      paragraphSection = false;
    }
    names.pop();
    namespaceScopes.pop();
  });
  return {
    write(chunk: string) {
      window += chunk;
      parser.write(chunk);
      if (capture && parser.position - capture.start > 128 * 1024)
        throw new PreviewError({ code: "word-limited-section-markup" });
      const keep = capture?.start ?? Math.max(offset, parser.position - 128 * 1024);
      window = window.slice(keep - offset);
      offset = keep;
    },
    finish() {
      parser.close();
      return sections;
    },
  };
}

// Keep whole body elements so every prefix and render batch is valid Word XML.
// Individual tables/paragraphs are bounded too: one giant element must not
// bypass the budget between yields on the main thread.
function wordDocuments(
  xml: string,
  incomplete: boolean,
  sections: ReturnType<ReturnType<typeof wordSections>["finish"]>,
) {
  const parser = xmlParser();
  const names: string[] = [];
  const batches: { content: string; end: number }[] = [];
  let prefix = "";
  let suffix = "";
  let boundary = 0;
  let batchStart = 0;
  let tags = 0;
  let elementTags = 0;
  let batchTags = 0;
  let elements = 0;
  // The text each open paragraph lays out (its w:t runs); a nested paragraph counts apart.
  const paragraphText: number[] = [];
  let inText = false;
  let truncated = incomplete;
  const limit = Symbol("Word preview limit");
  const countText = (text: string) => {
    if (!inText || paragraphText.length === 0) return;
    const length = paragraphText.at(-1)! + text.length;
    if (length > WORD_LIMITS.paragraphText) throw limit;
    paragraphText[paragraphText.length - 1] = length;
  };
  parser.on("text", countText);
  parser.on("cdata", countText);
  parser.on("opentag", (tag) => {
    names.push(tag.name);
    if (prefix && tag.local === "p") paragraphText.push(0);
    if (tag.local === "t") inText = true;
    if (names.length === 2 && tag.local === "body") {
      prefix = xml.slice(0, parser.position).replace(/\/>$/, ">");
      suffix = `</${tag.name}></${names[0]}>`;
      boundary = batchStart = parser.position;
    } else if (prefix && names.length > 2) {
      if (names.length === 3 && ++elements > WORD_LIMITS.bodyElements) throw limit;
      tags++;
      elementTags++;
      batchTags++;
      if (tags > WORD_LIMITS.bodyTags || elementTags > WORD_LIMITS.elementTags) throw limit;
    }
    if (names.length > 64) throw limit;
  });
  parser.on("closetag", (tag) => {
    if (prefix && tag.local === "p") paragraphText.pop();
    if (tag.local === "t") inText = false;
    if (prefix && names.length === 3 && tag.local !== "sectPr") {
      if (parser.position - prefix.length > WORD_LIMITS.bodyBytes) throw limit;
      boundary = parser.position;
      elementTags = 0;
      if (batchTags >= 500) {
        batches.push({ content: xml.slice(batchStart, boundary), end: boundary });
        batchStart = boundary;
        batchTags = 0;
      }
    }
    names.pop();
  });
  try {
    for (let offset = 0; offset < xml.length; offset += 16 * 1024) {
      parser.write(xml.slice(offset, offset + 16 * 1024));
    }
    if (!incomplete) parser.close();
  } catch (cause) {
    if (cause !== limit) throw cause;
    truncated = true;
  }
  if (!prefix) throw new PreviewError({ code: "word-no-body" });
  if (boundary > batchStart || batches.length === 0)
    batches.push({ content: xml.slice(batchStart, boundary), end: boundary });
  const documents: string[] = [];
  let length = 0;
  let markup = 0;
  for (const batch of batches) {
    const section = sections.find((section) => section.body || section.end >= batch.end);
    const document = prefix + batch.content + (section?.xml ?? "") + suffix;
    length += batch.content.length;
    markup += batch.content.match(/<(?![!?/])/g)?.length ?? 0;
    if (length > WORD_LIMITS.bodyBytes || markup > WORD_LIMITS.bodyTags) {
      truncated = true;
      break;
    }
    documents.push(document);
  }
  if (documents.length === 0) throw new PreviewError({ code: "word-section-markup" });
  return { documents, truncated };
}

const WORD_NAMESPACES = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);

/**
 * Text with its phonetic guide after it, as `漢字（かんじ）`. The engine skips a whole `w:ruby`, the text it annotates
 * included, so the runs of both come out of the run that holds them.
 */
function inlineRuby(xml: string) {
  if (!xml.includes("ruby")) return xml;
  const parser = xmlParser();
  type Run = { name: string; propertiesStart: number; properties: string };
  type Part = { start: number; end: number };
  const open: { local: string; run: Run | undefined }[] = [];
  const edits: (Part & { run: Run; base: string; guide: string })[] = [];
  let ruby:
    | { start: number; depth: number; run: Run; base?: Part; guide?: Part; texts: Part[] }
    | undefined;
  const tagStart = () => xml.lastIndexOf("<", parser.position - 1);
  parser.on("opentag", (tag) => {
    const local = WORD_NAMESPACES.has(tag.uri) ? tag.local : "";
    const parent = open.at(-1);
    open.push({
      local,
      run: local === "r" ? { name: tag.name, propertiesStart: 0, properties: "" } : undefined,
    });
    if (ruby) {
      const part = { start: parser.position, end: -1 };
      if (open.length === ruby.depth + 1 && local === "rubyBase") ruby.base ??= part;
      if (open.length === ruby.depth + 1 && local === "rt") ruby.guide ??= part;
      if (local === "t" && !tag.isSelfClosing && open[ruby.depth]?.local === "rt")
        ruby.texts.push(part);
    } else if (parent?.run && local === "rPr") parent.run.propertiesStart = tagStart();
    else if (parent?.run && local === "ruby")
      ruby = { start: tagStart(), depth: open.length, run: parent.run, texts: [] };
  });
  parser.on("closetag", (tag) => {
    const { local } = open.at(-1)!;
    const depth = open.length;
    open.pop();
    const run = open.at(-1)?.run;
    if (ruby) {
      const end = tag.isSelfClosing ? parser.position : tagStart();
      const part =
        local === "t"
          ? ruby.texts.at(-1)
          : depth !== ruby.depth + 1
            ? undefined
            : local === "rubyBase"
              ? ruby.base
              : local === "rt"
                ? ruby.guide
                : undefined;
      if (part?.end === -1) part.end = end;
      if (depth !== ruby.depth) return;
      const { base, guide, texts } = ruby;
      const first = texts.find((part) => part.end > part.start);
      const last = texts.findLast((part) => part.end > part.start);
      edits.push({
        start: ruby.start,
        end: parser.position,
        run: ruby.run,
        base: base ? xml.slice(base.start, base.end) : "",
        guide:
          guide && first && last
            ? `${xml.slice(guide.start, first.start)}（${xml.slice(first.start, last.end)}）${xml.slice(last.end, guide.end)}`
            : "",
      });
      ruby = undefined;
    } else if (run && local === "rPr")
      run.properties = xml.slice(run.propertiesStart, parser.position);
  });
  parser.write(xml).close();
  let result = "";
  let offset = 0;
  // Each run cut in two repeats its properties; they may double the part at most.
  let repeated = xml.length;
  for (const { start, end, run, base, guide } of edits) {
    repeated -= run.properties.length;
    result += `${xml.slice(offset, start)}</${run.name}>${base}${guide}<${run.name}>${repeated > 0 ? run.properties : ""}`;
    offset = end;
  }
  return result + xml.slice(offset);
}

const SPREADSHEET_NAMESPACES = new Set([
  "",
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  "http://purl.oclc.org/ooxml/spreadsheetml/main",
]);
const RELATIONSHIP_NAMESPACES = new Set([
  "",
  "http://schemas.openxmlformats.org/package/2006/relationships",
]);
const isRelationshipReference = (uri: string) =>
  uri === "http://schemas.openxmlformats.org/officeDocument/2006/relationships" ||
  uri === "http://purl.oclc.org/ooxml/officeDocument/relationships";

/** Elements whose attributes place or select something the limits check; none needs a prefix of its own. */
const CHECKED_ELEMENTS = new Set([
  "row",
  "c",
  "dimension",
  "mergeCell",
  "col",
  "sheetView",
  "sheetFormatPr",
  "Relationship",
]);

/**
 * A workbook part with only what its own `namespaces` define, so the limits see what the engine reads. The engine
 * matches elements and attributes by local name alone and takes the first match, `xmlns:r="C1000000"` included; Excel
 * ignores all of these. It does not draw the extensions other namespaces hold, so nothing shown is lost.
 */
function engineMarkup(xml: string, namespaces: ReadonlySet<string>, maxDepth = Infinity) {
  const parser = xmlParser();
  let kept = "";
  let offset = 0;
  let depth = 0;
  let omittedDepth = 0;
  parser.on("opentag", (tag) => {
    if (++depth > maxDepth) throw new PreviewError({ code: "workbook-xml-nesting" });
    if (depth === 1 && CHECKED_ELEMENTS.has(tag.local))
      throw new PreviewError({ code: "workbook-structure" });
    if (omittedDepth || depth === 1) return;
    const start = xml.lastIndexOf("<", parser.position - 1);
    // Phonetic runs are the reading of a text, which Excel does not show as part of it.
    if (
      !namespaces.has(tag.uri) ||
      (tag.local === "rPh" && namespaces === SPREADSHEET_NAMESPACES)
    ) {
      omittedDepth = depth;
      kept += xml.slice(offset, start);
      return;
    }
    let opening = `<${tag.name}`;
    let dropped = false;
    for (const { name, prefix, local, uri, value } of Object.values(tag.attributes)) {
      const declares = prefix === "xmlns" && local !== "";
      const keep = declares
        ? !CHECKED_ELEMENTS.has(tag.local) &&
          (namespaces.has(value) || isRelationshipReference(value))
        : !prefix ||
          name === "xmlns" ||
          name === "xml:space" ||
          (local === "id" && isRelationshipReference(uri));
      if (keep) opening += ` ${name}="${escapeAttribute(value)}"`;
      else dropped = true;
    }
    if (!dropped) return;
    kept += xml.slice(offset, start) + opening + (tag.isSelfClosing ? "/>" : ">");
    offset = parser.position;
  });
  parser.on("closetag", () => {
    if (depth-- !== omittedDepth) return;
    omittedDepth = 0;
    offset = parser.position;
  });
  parser.write(xml).close();
  return kept + xml.slice(offset);
}

const escapeAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replace(/[\t\n\r]/g, (space) => `&#${space.charCodeAt(0)};`);

/** Whether a formula in the sheet holds a result a calculation left: anything but 0, false and nothing. */
function hasCalculatedResult(xml: string) {
  if (!/<(?:[^\s<>/:]+:)?f[\s/>]/.test(xml)) return false;
  const parser = xmlParser();
  const found = Symbol("Calculated result");
  let formula = false;
  let reading = false;
  let value = "";
  parser.on("opentag", (tag) => {
    if (!SPREADSHEET_NAMESPACES.has(tag.uri)) return;
    if (tag.local === "c") {
      formula = false;
      value = "";
    } else if (tag.local === "f") formula = true;
    else if (tag.local === "v") reading = true;
  });
  const read = (chunk: string) => {
    if (reading) value += chunk;
  };
  parser.on("text", read);
  parser.on("cdata", read);
  parser.on("closetag", (tag) => {
    if (!SPREADSHEET_NAMESPACES.has(tag.uri)) return;
    if (tag.local === "v") reading = false;
    if (tag.local === "c" && formula && value.trim() && Number(value) !== 0) throw found;
  });
  try {
    parser.write(xml).close();
  } catch (cause) {
    if (cause !== found) throw cause;
    return true;
  }
  return false;
}

/**
 * A sheet within the limits. With `savedResults`, a formula whose result the file holds becomes that result: the engine
 * recalculates every formula it reads, and where it differs from Excel (rows a filter hides, for one) it shows another
 * number. A formula without a result stays for the engine to calculate.
 */
function boundedWorksheet(
  xml: string,
  strings: readonly string[],
  budget: { remaining: number; cells: number },
  savedResults: boolean,
  dates: ReturnType<typeof japaneseDateStyles> | undefined,
) {
  xml = engineMarkup(xml, SPREADSHEET_NAMESPACES, 64);
  const parser = xmlParser();
  const rows = new Map<number, Map<number, string>>();
  const rowTags = new Map<number, string>();
  const metadataAttributes = new Map<
    string,
    {
      ref: string | undefined;
      min: string | undefined;
      max: string | undefined;
      hidden: string | undefined;
    }
  >();
  let dataStart = 0;
  let dataTag = 0;
  let dataPrefix = "";
  let dataNamespace = "";
  let dataEnd = 0;
  let defaultWidth: number | undefined;
  let gridlines: boolean | undefined;
  const sizedColumns: { min: number; max: number }[] = [];
  let emptyData = false;
  let inData = false;
  let depth = 0;
  let row = 0;
  let explicitRow = false;
  let rowTag = "";
  let column = 0;
  let maxRow = 0;
  let maxColumn = 0;
  let cells = new Map<number, string>();
  let cell: {
    start: number;
    opening: string;
    name: string;
    prefix: string;
    selfClosing: boolean;
    text: string;
    value: string;
    reading: string;
    shared: boolean;
    number: boolean;
    style: number | undefined;
    formula: { start: number; end: number; group: string; master: boolean } | undefined;
    saved: boolean;
  } | null = null;
  // Shared formulas whose text went with their cell, and the ones a cell without a result still needs.
  const sharedFormulas = new Map<string, () => void>();
  const neededFormulas = new Set<string>();
  let truncated = false;
  const coordinate = (ref: string) => {
    const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
    if (!match) throw new PreviewError({ code: "workbook-cell-coordinates" });
    let col = 0;
    for (const letter of match[1]!) col = col * 26 + letter.charCodeAt(0) - 64;
    const line = Number(match[2]);
    if (col > 16384 || line > 1048576) throw new PreviewError({ code: "workbook-dimensions" });
    return { col, line };
  };
  parser.on("opentag", (tag) => {
    depth++;
    if (depth > 64) throw new PreviewError({ code: "workbook-xml-nesting" });
    if (
      (tag.local === "row" && (depth !== 3 || !inData)) ||
      (tag.local === "c" && (depth !== 4 || !inData)) ||
      ((tag.local === "dimension" || tag.local === "sheetData") && depth !== 2) ||
      (tag.local === "sheetData" && dataStart > 0)
    )
      throw new PreviewError({ code: "workbook-structure" });
    const attribute = (name: string) => tag.attributes[name]?.value;
    if (["dimension", "mergeCell", "col"].includes(tag.local))
      metadataAttributes.set(
        xml.slice(xml.lastIndexOf("<", parser.position - 1), parser.position),
        {
          ref: attribute("ref"),
          min: attribute("min"),
          max: attribute("max"),
          hidden: attribute("hidden"),
        },
      );
    // The engine draws gridlines on every sheet, so the first view's choice travels beside the bytes.
    if (depth === 3 && tag.local === "sheetView" && gridlines === undefined) {
      const shown = attribute("showGridLines");
      gridlines = shown !== "0" && shown !== "false";
    }
    if (depth === 2 && tag.local === "sheetFormatPr") {
      const width = Number(attribute("defaultColWidth") ?? Number.NaN);
      if (width >= 0 && width <= 255) defaultWidth = width;
    }
    if (depth === 3 && tag.local === "col") {
      const hidden = attribute("hidden");
      const min = Number(attribute("min") ?? 1);
      const max = Number(attribute("max") ?? min);
      if (
        (attribute("width") !== undefined || hidden === "1" || hidden === "true") &&
        Number.isInteger(min) &&
        Number.isInteger(max)
      )
        sizedColumns.push({ min, max });
    }
    if (depth === 2 && tag.local === "sheetData") {
      dataStart = parser.position;
      dataTag = xml.lastIndexOf("<", parser.position - 1);
      dataPrefix = tag.prefix ? `${tag.prefix}:` : "";
      dataNamespace = tag.uri
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;");
      emptyData = tag.isSelfClosing;
      inData = true;
    }
    // A dimension past the limits loses nothing by itself; the cells past them say whether content is lost.
    if (depth === 2 && tag.local === "dimension") {
      for (const ref of (attribute("ref") ?? "").split(":")) coordinate(ref);
    } else if (depth === 3 && tag.local === "row") {
      explicitRow = attribute("r") !== undefined;
      row = attribute("r") === undefined ? row + 1 : Number(attribute("r"));
      if (!Number.isInteger(row) || row < 1 || row > 1048576)
        throw new PreviewError({ code: "workbook-row-coordinates" });
      rowTag = xml
        .slice(xml.lastIndexOf("<", parser.position - 1), parser.position)
        .replace(/\/>$/, ">");
      column = 0;
      cells = rows.get(row) ?? new Map<number, string>();
      if (row > OFFICE_PREVIEW_MAX_ROWS) throw new PreviewError({ code: "workbook-too-many-rows" });
    } else if (depth === 4 && tag.local === "c") {
      const ref = attribute("r");
      const position = ref ? coordinate(ref) : { col: column + 1, line: row };
      if (!explicitRow && column === 0) row = position.line;
      column = position.col;
      if (row < 1 || position.line !== row)
        throw new PreviewError({ code: "workbook-inconsistent-rows" });
      if (row > OFFICE_PREVIEW_MAX_ROWS || column > OFFICE_PREVIEW_MAX_COLUMNS) {
        truncated = true;
        return;
      }
      maxRow = Math.max(maxRow, row);
      maxColumn = Math.max(maxColumn, column);
      if (++budget.cells > 2_000_000 || maxRow * maxColumn > 8_000_000)
        throw new PreviewError({ code: "workbook-too-many-cells" });
      // Explicit coordinates also bound sheets whose rows/cells omit r.
      let letters = "";
      for (let value = column; value > 0; value = Math.floor((value - 1) / 26))
        letters = String.fromCharCode(65 + ((value - 1) % 26)) + letters;
      const style = attribute("s");
      const type = attribute("t");
      if ((style && !/^\d{1,6}$/.test(style)) || (type && !/^[a-zA-Z]+$/.test(type)))
        throw new PreviewError({ code: "workbook-cell-metadata" });
      cell = {
        start: parser.position,
        opening: xml
          .slice(xml.lastIndexOf("<", parser.position - 1), parser.position)
          .replace(/\/?>$/, `${ref ? "" : ` r="${letters}${row}"`}>`),
        name: tag.name,
        prefix: tag.prefix ? `${tag.prefix}:` : "",
        selfClosing: tag.isSelfClosing,
        text: "",
        value: "",
        reading: "",
        shared: type === "s",
        style: style && (!type || type === "n") ? Number(style) : undefined,
        number: !type || type === "n" || type === "b" || type === "e",
        formula: undefined,
        saved: false,
      };
    }
    if (cell && depth === 5 && tag.local === "f")
      cell.formula = {
        start: xml.lastIndexOf("<", parser.position - 1),
        end: 0,
        group: attribute("t") === "shared" ? (attribute("si") ?? "") : "",
        master: attribute("ref") !== undefined,
      };
    // An empty text is a result too; without its type, an empty value means the writer left none.
    if (cell && tag.local === "v" && /\st\s*=\s*["']str["']/.test(cell.opening)) cell.saved = true;
    // The engine joins the text around an element that stands inside a text.
    if (cell?.reading) throw new PreviewError({ code: "workbook-structure" });
    if (cell && (tag.local === "t" || tag.local === "v")) cell.reading = tag.local;
  });
  const readCellText = (chunk: string) => {
    if (cell?.reading === "t") cell.text += chunk;
    if (cell?.reading === "v") cell.value += chunk;
  };
  parser.on("text", readCellText);
  parser.on("cdata", readCellText);
  parser.on("closetag", (tag) => {
    if (depth === 4 && tag.local === "c" && cell) {
      const end = cell.selfClosing ? cell.start : xml.lastIndexOf("<", parser.position - 1);
      const whole = cell.opening + xml.slice(cell.start, end) + `</${cell.name}>`;
      let raw = whole;
      const formula = cell.formula;
      if (savedResults && formula && (cell.saved || cell.value || cell.text)) {
        raw =
          cell.opening +
          xml.slice(cell.start, formula.start) +
          xml.slice(formula.end, end) +
          `</${cell.name}>`;
        if (formula.group && formula.master) {
          const at = column;
          const line = cells;
          sharedFormulas.set(formula.group, () => line.set(at, whole));
        }
      } else if (formula?.group) neededFormulas.add(formula.group);
      if (cell.style !== undefined && cell.value && (!formula || raw !== whole)) {
        const style = dates?.styleFor(cell.style, Number(cell.value));
        if (style !== undefined)
          raw = raw.replace(/^(<[^>]*?\ss\s*=\s*)(?:"[^"]*"|'[^']*')/, `$1"${style}"`);
      }
      // Which one the engine shows depends on the type, so the longest counts.
      const shown = [
        cell.shared ? (strings[Number(cell.value)] ?? "") : "",
        cell.text,
        cell.value,
      ].toSorted((a, b) => b.length - a.length)[0]!;
      // Part of a number is another number, and formulas would add it up, so numbers stay whole beside the text budget.
      const number = cell.number && !cell.text && shown.length <= 64;
      const kept = number ? shown : graphemePrefix(shown, Math.min(4096, budget.remaining));
      if (!number) budget.remaining -= kept.length;
      if (kept.length < shown.length) {
        truncated = true;
        const escape = (s: string) =>
          s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        cells.set(
          column,
          cell.opening
            .replace(/\s+t\s*=\s*(?:"[^"]*"|'[^']*')/, "")
            .replace(/>$/, ' t="inlineStr">') +
            `<${cell.prefix}is><${cell.prefix}t>` +
            escape(kept) +
            `</${cell.prefix}t></${cell.prefix}is></${cell.name}>`,
        );
      } else cells.set(column, raw);
      cell = null;
    } else if (depth === 3 && tag.local === "row" && row <= OFFICE_PREVIEW_MAX_ROWS) {
      rows.set(row, cells);
      rowTags.set(row, rowTag);
    }
    if (depth === 2 && tag.local === "sheetData") {
      dataEnd = emptyData ? parser.position : xml.lastIndexOf("<", parser.position - 1);
      inData = false;
    }
    if (cell?.formula && depth === 5 && tag.local === "f") cell.formula.end = parser.position;
    if (cell?.reading === tag.local) cell.reading = "";
    depth--;
  });
  parser.write(xml).close();
  for (const group of neededFormulas) sharedFormulas.get(group)?.();
  if (!dataStart) throw new PreviewError({ code: "workbook-no-data" });
  const boundRange = (ref: string) => {
    const [a, b = a] = ref.split(":");
    const first = coordinate(a!);
    const last = coordinate(b!);
    if (first.col > OFFICE_PREVIEW_MAX_COLUMNS || first.line > OFFICE_PREVIEW_MAX_ROWS) return "";
    let letters = "";
    for (
      let col = Math.min(OFFICE_PREVIEW_MAX_COLUMNS, last.col);
      col > 0;
      col = Math.floor((col - 1) / 26)
    )
      letters = String.fromCharCode(65 + ((col - 1) % 26)) + letters;
    return a + ":" + letters + Math.min(OFFICE_PREVIEW_MAX_ROWS, last.line);
  };
  const metadata = (part: string) =>
    part.replace(
      /(<((?:[^\s<>/:]+:)?(?:dimension|mergeCell|col))\b(?:[^"'<>]|"[^"]*"|'[^']*')*>)(?:\s*<\/\2\s*>)?/g,
      (tag: string, opening: string) => {
        const attributes = metadataAttributes.get(opening);
        if (!attributes) return tag;
        const replace = (name: string, value: string) => {
          const pattern = new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`);
          tag = pattern.test(tag)
            ? tag.replace(pattern, ` ${name}="${value}"`)
            : tag.replace(/\/?>/, (end) => ` ${name}="${value}"${end}`);
        };
        if (attributes.ref !== undefined) {
          const bounded = boundRange(attributes.ref);
          if (!bounded) return "";
          replace("ref", bounded);
        }
        if (/<(?:[^\s<>/:]+:)?col\b/.test(opening)) {
          const min = Math.max(1, Number(attributes.min ?? 1));
          // Hidden columns keep their full span, or the columns past the limit would show again.
          const hidden = attributes.hidden === "1" || attributes.hidden === "true";
          const max = Math.min(
            hidden ? 16384 : OFFICE_PREVIEW_MAX_COLUMNS,
            Number(attributes.max ?? 16384),
          );
          if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) return "";
          replace("min", String(min));
          replace("max", String(max));
        }
        return tag;
      },
    );
  // The engine sizes columns without a width at Excel's 8.43 characters and ignores `defaultColWidth`, so the
  // columns it covers get that width spelled out. A second `<cols>` is valid: the schema allows any number.
  let defaultColumns = "";
  if (defaultWidth !== undefined) {
    let next = 1;
    for (const span of sizedColumns.toSorted((a, b) => a.min - b.min)) {
      if (span.min > next)
        defaultColumns += `<${dataPrefix}col min="${next}" max="${Math.min(span.min - 1, OFFICE_PREVIEW_MAX_COLUMNS)}" width="${defaultWidth}"/>`;
      next = Math.max(next, span.max + 1);
      if (next > OFFICE_PREVIEW_MAX_COLUMNS) break;
    }
    if (next <= OFFICE_PREVIEW_MAX_COLUMNS)
      defaultColumns += `<${dataPrefix}col min="${next}" max="${OFFICE_PREVIEW_MAX_COLUMNS}" width="${defaultWidth}"/>`;
    if (defaultColumns)
      defaultColumns = `<${dataPrefix}cols xmlns${dataPrefix ? `:${dataPrefix.slice(0, -1)}` : ""}="${dataNamespace}">${defaultColumns}</${dataPrefix}cols>`;
  }
  const head = (part: string) =>
    metadata(part.slice(0, dataTag) + defaultColumns + part.slice(dataTag));
  return {
    xml: emptyData
      ? head(xml)
      : `${head(xml.slice(0, dataStart))}${[...rows]
          .sort(([a], [b]) => a - b)
          .map(
            ([line, values]) =>
              `${rowTags.get(line) ?? `<row r="${line}">`}${[...values]
                .sort(([a], [b]) => a - b)
                .map(([, value]) => value)
                .join("")}</${/^<([^\s>]+)/.exec(rowTags.get(line) ?? "<row>")![1]}>`,
          )
          .join("")}${metadata(xml.slice(dataEnd))}`,
    truncated,
    gridlines: gridlines ?? true,
  };
}

/**
 * A stylesheet as Excel reads it, in the terms the engine understands. The engine takes a number format id under 164 as
 * Excel's built-in one, though workbooks define their own there (Excel writes its locale formats 5 to 8 that way), so
 * those move to free ids. It also reads `<u val="…">` as a boolean, which loses every named underline but the bare one.
 */
function engineStyles(xml: string) {
  const name = (local: string) => `<((?:[\\w.-]+:)?)${local}\\b`;
  const blocks = new Map<string, { start: number; end: number }>();
  const parser = xmlParser();
  let depth = 0;
  parser.on("opentag", (tag) => {
    if (++depth > 64) throw new PreviewError({ code: "workbook-xml-nesting" });
    if (depth !== 2 || !["numFmts", "cellStyleXfs", "cellXfs"].includes(tag.local)) return;
    if (blocks.has(tag.local)) throw new PreviewError({ code: "workbook-duplicate-styles" });
    blocks.set(tag.local, {
      start: xml.lastIndexOf("<", parser.position - 1),
      end: parser.position,
    });
  });
  parser.on("closetag", (tag) => {
    if (depth === 2) {
      const block = blocks.get(tag.local);
      if (block) block.end = parser.position;
    }
    depth--;
  });
  parser.write(xml).close();
  const id = /(numFmtId\s*=\s*)(["'])(\d+)\2/g;
  const moved = new Map<number, number>();
  const formatBlock = blocks.get("numFmts");
  const formats = formatBlock ? xml.slice(formatBlock.start, formatBlock.end) : "";
  const used = new Set([...formats.matchAll(id)].map((match) => Number(match[3])));
  let next = 164;
  const renumber = (part: string, assign: boolean) =>
    part.replace(id, (attribute: string, key: string, quote: string, value: string) => {
      const number = Number(value);
      if (assign && number < 164 && !moved.has(number)) {
        while (used.has(next)) next++;
        if (next > 65535) throw new PreviewError({ code: "workbook-number-formats" });
        moved.set(number, next++);
      }
      const to = moved.get(number);
      return to === undefined ? attribute : `${key}${quote}${to}${quote}`;
    });
  const numberedFormats = renumber(formats, true);
  const parts: string[] = [];
  let offset = 0;
  for (const [local, block] of blocks) {
    parts.push(
      xml.slice(offset, block.start),
      local === "numFmts" ? numberedFormats : renumber(xml.slice(block.start, block.end), false),
    );
    offset = block.end;
  }
  parts.push(xml.slice(offset));
  return parts
    .join("")
    .replace(
      new RegExp(
        `${name("u")}\\s+val\\s*=\\s*(["'])(?:single|double|singleAccounting|doubleAccounting)\\2\\s*(?:/>|>\\s*</\\1u\\s*>)`,
        "g",
      ),
      "<$1u/>",
    );
}

/** Dates with an era or a weekday need a style of their own per value; past this many they show a Western year. */
const MAX_DATE_STYLES = 4_096;

/**
 * Japanese dates in the terms the engine understands. An era's year is no part of a format, so a cell whose format asks
 * for it gets a copy of its style with the era and weekday written into the format: the cell stays a number.
 */
function japaneseDateStyles(xml: string, date1904: boolean) {
  type Range = { start: number; end: number };
  const formats = new Map<number, Range & { name: string; code: string }>();
  const styles: (Range & { format: number })[] = [];
  const charsets = new Set<string>();
  const parents: string[] = [];
  let root = { end: 0, prefix: "" };
  let formatsEnd = 0;
  let stylesEnd = 0;
  const parser = xmlParser();
  parser.on("opentag", (tag) => {
    const parent = parents.at(-1);
    parents.push(tag.local);
    const attribute = (name: string) => tag.attributes[name]?.value;
    const range = { start: xml.lastIndexOf("<", parser.position - 1), end: parser.position };
    if (parents.length === 1)
      root = { end: parser.position, prefix: tag.prefix ? `${tag.prefix}:` : "" };
    if (tag.local === "charset") charsets.add(attribute("val") ?? "");
    if (parents.length !== 3) return;
    const id = Number(attribute("numFmtId") ?? 0);
    if (parent === "numFmts" && tag.local === "numFmt")
      formats.set(id, { ...range, name: tag.name, code: attribute("formatCode") ?? "" });
    if (parent === "cellXfs" && tag.local === "xf") styles.push({ ...range, format: id });
  });
  parser.on("closetag", (tag) => {
    const start = tag.isSelfClosing ? 0 : xml.lastIndexOf("<", parser.position - 1);
    if (parents.length === 2 && tag.local === "numFmts") formatsEnd = start;
    if (parents.length === 2 && tag.local === "cellXfs") stylesEnd = start;
    if (parents.length === 3 && parents[1] === "cellXfs" && tag.local === "xf")
      styles.at(-1)!.end = parser.position;
    parents.pop();
  });
  parser.write(xml).close();
  // Fonts say which East Asian language a file is in; the same ids stand for other formats in Chinese and Korean.
  const japanese =
    charsets.has("128") || !["129", "134", "136"].some((charset) => charsets.has(charset));
  let nextFormat = Math.max(163, ...formats.keys()) + 1;
  let addedFormats = "";
  let addedStyles = "";
  let addedStyleCount = 0;
  const formatIds = new Map<string, number>();
  const addFormat = (code: string) => {
    let id = formatIds.get(code);
    if (id === undefined) {
      id = nextFormat++;
      formatIds.set(code, id);
      addedFormats += `<${root.prefix}numFmt numFmtId="${id}" formatCode="${escapeAttribute(code)}"/>`;
    }
    return id;
  };
  const withFormat = (style: Range, id: number) =>
    xml
      .slice(style.start, style.end)
      .replace(/(\snumFmtId\s*=\s*)(?:"[^"]*"|'[^']*')/, `$1"${id}"`);
  const edits: (Range & { text: string })[] = [];
  const dates = new Map<number, JapaneseDateFormat>();
  for (const [id, format] of formats) {
    const date = japaneseDateFormat(format.code, japanese);
    if (!date) continue;
    dates.set(id, date);
    edits.push({
      ...format,
      text: xml
        .slice(format.start, format.end)
        .replace(
          /(\sformatCode\s*=\s*)(?:"[^"]*"|'[^']*')/,
          (_, name: string) => `${name}"${escapeAttribute(date.western)}"`,
        ),
    });
  }
  for (const style of styles) {
    const code = formats.has(style.format)
      ? undefined
      : JAPANESE_BUILT_IN_FORMATS.get(style.format);
    if (!code || !japanese) continue;
    const date = japaneseDateFormat(code, true);
    if (date) dates.set(style.format, date);
    edits.push({
      start: style.start,
      end: style.end,
      text: withFormat(style, addFormat(date?.western ?? code)),
    });
  }
  const copies = new Map<string, number>();
  return {
    /** The style that shows this date in full, if it needs one. */
    styleFor(index: number, value: number) {
      const style = styles[index];
      const code = style && dates.get(style.format)?.on(date1904 ? value + 1462 : value);
      if (!style || code === undefined) return undefined;
      const key = `${index}:${code}`;
      const known = copies.get(key);
      if (known !== undefined || addedStyleCount === MAX_DATE_STYLES) return known;
      const copy = styles.length + addedStyleCount++;
      copies.set(key, copy);
      addedStyles += withFormat(style, addFormat(code));
      return copy;
    },
    finish() {
      if (addedStyles) edits.push({ start: stylesEnd, end: stylesEnd, text: addedStyles });
      if (addedFormats)
        edits.push(
          formatsEnd
            ? { start: formatsEnd, end: formatsEnd, text: addedFormats }
            : {
                start: root.end,
                end: root.end,
                // oxlint-disable-next-line t3code/no-untranslated-copy -- stylesheet XML
                text: `<${root.prefix}numFmts>${addedFormats}</${root.prefix}numFmts>`,
              },
        );
      let result = "";
      let offset = 0;
      for (const edit of edits.toSorted((a, b) => a.start - b.start)) {
        result += xml.slice(offset, edit.start) + edit.text;
        offset = edit.end;
      }
      return result + xml.slice(offset);
    },
  };
}

async function boundWorkbook(archive: JSZip) {
  const paths = new Map<string, string>();
  // Chart sheets and other non-grid sheets hold no cells to bound.
  const otherSheets = new Set<string>();
  let sharedPath = "xl/sharedStrings.xml";
  let stylesPath = "xl/styles.xml";
  let themePath = "xl/theme/theme1.xml";
  // The limits and the engine must pick the same parts, so both read the same narrowed markup.
  const narrowed = async (path: string, namespaces: ReadonlySet<string>) => {
    const xml = await archive.file(path)?.async("string");
    if (!xml) return "";
    const result = engineMarkup(xml, namespaces);
    archive.file(path, result);
    return result;
  };
  const relationshipIds = new Set<string>();
  let hasSharedStrings = false;
  const relationships = xmlParser();
  relationships.on("opentag", (tag) => {
    if (tag.local !== "Relationship") return;
    const type = tag.attributes.Type?.value;
    const relationshipId = tag.attributes.Id?.value ?? "";
    if (relationshipIds.has(relationshipId)) throw new PreviewError({ code: "workbook-structure" });
    relationshipIds.add(relationshipId);
    const target = tag.attributes.Target?.value ?? "";
    // Resolve as the engine does: literal ZIP names split on `/`, never URL syntax or escapes.
    const segments = target.startsWith("/") ? [] : ["xl"];
    for (const segment of target.split("/")) {
      if (segment === "..") segments.pop();
      else if (segment && segment !== ".") segments.push(segment);
    }
    const external = tag.attributes.TargetMode?.value.toLowerCase() === "external";
    // The engine reads an external worksheet from its default part, so leave it unresolved to refuse it.
    const path = external && type?.endsWith("/worksheet") ? "" : segments.join("/");
    if (type?.endsWith("/worksheet")) paths.set(tag.attributes.Id?.value ?? "", path);
    else if (/\/(?:chartsheet|dialogsheet|xlMacrosheet|xlIntlMacrosheet)$/.test(type ?? ""))
      otherSheets.add(tag.attributes.Id?.value ?? "");
    if (type?.endsWith("/sharedStrings")) {
      if (hasSharedStrings || external) throw new PreviewError({ code: "workbook-structure" });
      hasSharedStrings = true;
      sharedPath = path;
    }
    if (type?.endsWith("/styles")) stylesPath = path;
    if (type?.endsWith("/theme")) themePath = path;
  });
  relationships
    .write(await narrowed("xl/_rels/workbook.xml.rels", RELATIONSHIP_NAMESPACES))
    .close();
  const sheetPaths: string[] = [];
  // Every sheet in workbook order, as the engine indexes them; chart sheets have no worksheet path.
  const sheetOrder: (string | undefined)[] = [];
  const workbook = xmlParser();
  // Writers that cannot calculate, such as XlsxWriter, save 0 for every formula and ask for this instead.
  let recalculates = false;
  let calculated = false;
  let date1904 = false;
  workbook.on("opentag", (tag) => {
    if (tag.local === "workbookPr")
      date1904 = ["1", "true"].includes(tag.attributes.date1904?.value ?? "");
    if (tag.local === "calcPr") {
      recalculates = ["1", "true"].includes(tag.attributes.fullCalcOnLoad?.value ?? "");
      calculated = tag.attributes.calcId !== undefined;
    }
    if (tag.local !== "sheet") return;
    const id = Object.values(tag.attributes).find((attribute) => attribute.local === "id")?.value;
    if (otherSheets.has(id ?? "")) {
      sheetOrder.push(undefined);
      return;
    }
    const path = paths.get(id ?? "");
    if (!path || sheetPaths.length === 100)
      throw new PreviewError({ code: "workbook-sheet-count" });
    sheetPaths.push(path);
    sheetOrder.push(path);
  });
  workbook.write(await narrowed("xl/workbook.xml", SPREADSHEET_NAMESPACES)).close();
  const theme = (await archive.file(themePath)?.async("string")) ?? "";
  const typeface = (font: string, fallback: string) =>
    new RegExp(
      `<(?:[\\w.-]+:)?${font}\\b[^>]*>\\s*<(?:[\\w.-]+:)?latin\\b[^>]*\\btypeface\\s*=\\s*["']([^"']+)["']`,
    ).exec(theme)?.[1] ?? fallback;
  const themeFonts = {
    major: typeface("majorFont", "Calibri Light"),
    minor: typeface("minorFont", "Calibri"),
  };
  const styles = await archive.file(stylesPath)?.async("string");
  const dates = styles ? japaneseDateStyles(engineStyles(styles), date1904) : undefined;
  const strings: string[] = [];
  const shared = await narrowed(sharedPath, SPREADSHEET_NAMESPACES);
  if (shared) {
    const parser = xmlParser();
    let text = "";
    let reading = false;
    let inString = false;
    parser.on("opentag", (tag) => {
      if (reading || (tag.local === "si" && inString))
        throw new PreviewError({ code: "workbook-structure" });
      if (tag.local === "si") {
        text = "";
        inString = true;
      }
      if (tag.local === "t") reading = true;
    });
    const readSharedText = (chunk: string) => {
      if (reading) text += chunk;
    };
    parser.on("text", readSharedText);
    parser.on("cdata", readSharedText);
    parser.on("closetag", (tag) => {
      if (tag.local === "t") reading = false;
      if (tag.local === "si") {
        strings.push(text);
        inString = false;
      }
    });
    parser.write(shared).close();
  }
  const budget = { remaining: 1024 * 1024, cells: 0 };
  // Apache POI saves the same 0 without asking. Nothing names the program that calculated the workbook then, but
  // LibreOffice leaves its name out too, so only a workbook without one other result is calculated.
  if (!recalculates && !calculated) {
    recalculates = true;
    for (const path of new Set(sheetPaths))
      if (hasCalculatedResult((await archive.file(path)?.async("string")) ?? "")) {
        recalculates = false;
        break;
      }
  }
  const bounded = new Map<string, { truncated: boolean; gridlines: boolean }>();
  for (const path of new Set(sheetPaths)) {
    const file = archive.file(path);
    if (!file) throw new PreviewError({ code: "workbook-missing-sheet" });
    const sheet = boundedWorksheet(
      await file.async("string"),
      strings,
      budget,
      !recalculates,
      dates,
    );
    archive.file(path, sheet.xml);
    bounded.set(path, sheet);
  }
  if (dates) archive.file(stylesPath, dates.finish());
  return {
    sheets: sheetOrder.map(
      (path) => (path && bounded.get(path)) || { truncated: false, gridlines: true },
    ),
    themeFonts,
  };
}

const WORD_RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const WORD_EXPANDED_PARTS = new Set(["footnotes", "endnotes", "comments", "header", "footer"]);
const WORD_DISABLED_PARTS = new Set(["commentsExtended", "fontTable", "aFChunk"]);
const WORD_BINARY_PARTS = new Set([
  "image",
  "font",
  "thumbnail",
  "audio",
  "video",
  "oleObject",
  "package",
  "printerSettings",
  "vbaProject",
  "origin",
  "certificate",
  // Package metadata can point to binary payloads; explicit XML still wins below.
  "core-properties",
  "extended-properties",
  "custom-properties",
  "signature",
]);

function isExternalWordTarget(targetMode: string, target: string) {
  return (
    targetMode.toLowerCase() === "external" ||
    /^(?:[a-z][a-z\d+.-]*:|\/\/|\\\\)/i.test(target.trim())
  );
}

// Match @betteroffice/docx's OPC resolver: literal paths on `/` or `\`, plus `%2e`-encoded `..`.
function resolveWordTarget(folder: string, target: string) {
  if (!target || target.includes("\0") || (target.charCodeAt(0) < 128 && target[1] === ":"))
    return "";
  const normalized = target.replaceAll("\\", "/");
  const segments = normalized.startsWith("/") ? [] : folder.split("/").filter(Boolean);
  for (const segment of normalized.split("/")) {
    if (/^(?:\.|%2e){2}$/i.test(segment)) {
      if (segments.length === 0) return "";
      segments.pop();
    } else if (segment && segment !== ".") {
      segments.push(segment);
    }
  }
  return segments.join("/");
}

function wordPartTypes() {
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const xmlParts = new Set([
    "word/document.xml",
    "docProps/app.xml",
    "docProps/core.xml",
    "docProps/custom.xml",
  ]);
  const roles = new Map<string, Set<string>>();
  const relationships = new Map<string, Map<string, string>>();
  return {
    roles,
    relationships,
    svg(path: string) {
      if (path === "[Content_Types].xml" || path.endsWith(".rels")) return false;
      const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
      return /^image\/svg\+xml$/i.test(overrides.get(path) ?? defaults.get(extension) ?? "");
    },
    binary(path: string) {
      const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
      const type = overrides.get(path) ?? defaults.get(extension) ?? "";
      // An XML relationship always wins over a misleading media content type.
      if (
        path === "[Content_Types].xml" ||
        extension === "rels" ||
        extension === "xml" ||
        xmlParts.has(path) ||
        /(?:\+xml|\/xml)$/i.test(type)
      )
        return false;
      return (
        [...(roles.get(path) ?? [])].some((role) => WORD_BINARY_PARTS.has(role)) ||
        /^(?:image|audio|video|font)\//i.test(type) ||
        /^(?:png|jpe?g|gif|webp|bmp|tiff?|ico|bin|sigs|cer|ttf|otf|odttf|woff2?)$/.test(
          extension,
        ) ||
        type === "application/octet-stream" ||
        type === "application/vnd.openxmlformats-package.digital-signature-origin"
      );
    },
    metadata(path: string, xml: string) {
      const parser = xmlParser();
      const removed: { start: number; end: number }[] = [];
      let start = -1;
      const isRels = path.endsWith(".rels");
      const folder =
        !isRels || path === "_rels/.rels" ? "" : path.replace(/_rels\/[^/]+\.rels$/, "");
      const owner =
        !isRels || path === "_rels/.rels" ? "" : path.replace(/_rels\/([^/]+)\.rels$/, "$1");
      parser.on("opentag", (tag) => {
        const attr = (name: string) => tag.attributes[name]?.value ?? "";
        if (path === "[Content_Types].xml") {
          if (tag.local === "Default")
            defaults.set(attr("Extension").toLowerCase(), attr("ContentType"));
          if (tag.local === "Override")
            overrides.set(attr("PartName").replace(/^\//, ""), attr("ContentType"));
        }
        if (tag.local !== "Relationship" || !isRels) return;
        const type = attr("Type");
        const role = type.slice(type.lastIndexOf("/") + 1);
        const rawTarget = attr("Target");
        const external = isExternalWordTarget(attr("TargetMode"), rawTarget);
        const target = external ? "" : resolveWordTarget(folder, rawTarget);
        if (target) {
          if (
            !WORD_BINARY_PARTS.has(role) &&
            role !== "hyperlink" &&
            (type.startsWith(WORD_RELATIONSHIP) ||
              role === "core-properties" ||
              role === "signature")
          )
            xmlParts.add(target);
          const types = roles.get(target) ?? new Set<string>();
          types.add(role);
          roles.set(target, types);
          const refs = relationships.get(owner) ?? new Map<string, string>();
          if (!refs.has(attr("Id"))) refs.set(attr("Id"), target);
          relationships.set(owner, refs);
          if (target === "word/document.xml" && role !== "officeDocument")
            throw new PreviewError({ code: "word-limited-aliased-part" });
        }
        if (
          !external &&
          type === WORD_RELATIONSHIP + "officeDocument" &&
          target !== "word/document.xml"
        )
          throw new PreviewError({ code: "word-limited-relationship" });
        if (
          (external && !(role === "hyperlink" && externalUrl(rawTarget))) ||
          WORD_DISABLED_PARTS.has(role)
        ) {
          start = xml.lastIndexOf("<", parser.position - 1);
        }
      });
      parser.on("closetag", (tag) => {
        if (tag.local === "Relationship" && start >= 0) {
          removed.push({ start, end: parser.position });
          start = -1;
        }
      });
      parser.write(xml).close();
      for (const range of removed.toReversed())
        xml = xml.slice(0, range.start) + xml.slice(range.end);
      return xml;
    },
  };
}

// Bound inherited style and numbering expansion before the engine loads it.
// Picture bullets can duplicate embedded images, so `pictures` locates those definitions to omit.
function wordXmlCost(xml: string, roles: Set<string> | undefined) {
  const parser = xmlParser();
  let depth = 0;
  let markup = 0;
  const limit = Symbol("Word style budget");
  const exceeded = {
    bytes: Infinity,
    markup: Infinity,
    pictures: [] as { start: number; end: number }[],
  };
  let styleCount = 0;
  let ownUnits = 0;
  const styles = new Map<
    string,
    { properties: Map<string, number>; base: string; linked: string }
  >();
  let style: { id: string; base: string; linked: string; properties: Map<string, number> } | null =
    null;
  const names: string[] = [];
  const definitions = new Map<string, { bytes: number; markup: number }>();
  const references: { id: string; selector: number }[] = [];
  let definition: { id: string; start: number; markup: number } | null = null;
  let reference: { id: string; selector: number } | null = null;
  const pictures: { start: number; end: number }[] = [];
  let picture: { start: number; depth: number } | null = null;
  parser.on("opentag", (tag) => {
    if (++depth > 64) throw new PreviewError({ code: "word-limited-xml-nesting" });
    markup++;
    const attr = (name: string) =>
      Object.values(tag.attributes).find((a) => a.local === name)?.value ?? "";
    names.push(tag.local === "tblStylePr" ? `${tag.local}:${attr("type")}` : tag.local);
    if (roles?.has("styles") && (tag.local === "style" || tag.local === "docDefaults")) {
      if (++styleCount > WORD_LIMITS.styles || attr("styleId").length > 256) throw limit;
      style = { id: attr("styleId"), properties: new Map(), base: "", linked: "" };
    }
    if (style) {
      if (tag.local === "basedOn") style.base = attr("val");
      else if (tag.local === "link") style.linked = attr("val");
      else if (names.length > 2 && tag.local !== "name") {
        const key = names.slice(2).join("/");
        const size = new TextEncoder().encode(
          xml.slice(xml.lastIndexOf("<", parser.position - 1), parser.position),
        ).length;
        if (++ownUnits > WORD_LIMITS.styleUnits) throw limit;
        style.properties.set(key, size);
      }
    }
    if (roles?.has("numbering")) {
      if (tag.local === "abstractNum")
        definition = {
          id: attr("abstractNumId"),
          start: xml.lastIndexOf("<", parser.position - 1),
          markup: markup - 1,
        };
      if (tag.local === "num") {
        if (references.length >= WORD_LIMITS.numberingReferences) throw limit;
        reference = { id: "", selector: attr("numId").length + 32 };
        references.push(reference);
      }
      if (tag.local === "abstractNumId" && reference) reference.id = attr("val");
    }
    if (!picture && (tag.local === "numPicBullet" || tag.local === "lvlPicBulletId"))
      picture = { start: xml.lastIndexOf("<", parser.position - 1), depth };
  });
  parser.on("closetag", (tag) => {
    if (picture?.depth === depth) {
      pictures.push({ start: picture.start, end: parser.position });
      picture = null;
    }
    if (definition && tag.local === "abstractNum") {
      const previous = definitions.get(definition.id);
      definitions.set(definition.id, {
        bytes:
          (previous?.bytes ?? 0) +
          new TextEncoder().encode(xml.slice(definition.start, parser.position)).length,
        markup: (previous?.markup ?? 0) + markup - definition.markup,
      });
      definition = null;
    }
    if (tag.local === "num") reference = null;
    if (style && (tag.local === "style" || tag.local === "docDefaults")) {
      styles.set(style.id, style);
      style = null;
    }
    names.pop();
    depth--;
  });
  try {
    parser.write(xml).close();
  } catch (cause) {
    if (cause !== limit) throw cause;
    return exceeded;
  }
  const rawBytes = new TextEncoder().encode(xml).length;
  if (roles?.has("styles")) {
    // Immutable parent pointers match processStyles' ordered merges (including
    // forward links and cycles) without copying an expanding property map.
    type Resolved = {
      properties: Map<string, number>;
      parent?: Resolved | undefined;
      depth: number;
    };
    const resolved = new Map<string, Resolved>();
    for (const [id, style] of styles) resolved.set(id, { properties: style.properties, depth: 1 });
    for (const [id, style] of styles) {
      const parent = style.base ? resolved.get(style.base) : undefined;
      if (parent && parent.depth >= 32) return exceeded;
      resolved.set(id, { properties: style.properties, parent, depth: (parent?.depth ?? 0) + 1 });
    }
    let bytes = 0;
    let expandedMarkup = 0;
    let visited = 0;
    let propertyVisits = 0;
    for (const [id, style] of styles) {
      for (const root of [
        resolved.get(id),
        style.linked ? resolved.get(style.linked) : undefined,
      ]) {
        const seen = new Set<string>();
        for (let node = root; node; node = node.parent) {
          if (++visited > WORD_LIMITS.styleVisits) return exceeded;
          for (const [key, size] of node.properties) {
            if (++propertyVisits > WORD_LIMITS.stylePropertyVisits) return exceeded;
            if (seen.has(key)) continue;
            // Latent styles never enter properties. Charge each own property
            // once per resolved style, including linked and default selectors.
            const copies = id ? 1 : 2;
            bytes += (size * 2 + id.length + 32) * copies;
            expandedMarkup += copies;
            if (bytes > WORD_LIMITS.styleBytes || expandedMarkup > WORD_LIMITS.styleUnits)
              return exceeded;
            seen.add(key);
          }
        }
      }
    }
    return { bytes, markup: expandedMarkup, pictures };
  }
  let bytes = rawBytes;
  if (roles?.has("numbering")) {
    for (const ref of references) {
      const cost = definitions.get(ref.id);
      if (!cost) continue;
      bytes += cost.bytes * 2 + cost.markup * ref.selector;
      markup += cost.markup;
      if (bytes > WORD_LIMITS.numberingBytes || markup > WORD_LIMITS.numberingMarkup)
        return exceeded;
    }
  }
  return { bytes, markup, pictures };
}

// Layout can repeat notes at references and headers/footers across pages.
// Charge those copies, not just the XML that defines them.
async function wordExpansion(
  archive: JSZip,
  parts: ReturnType<typeof wordPartTypes>,
  mediaSizes: Map<string, number>,
  auxiliaryCosts: Map<string, { bytes: number; markup: number }>,
  documents: string[],
) {
  type Cost = { bytes: number; markup: number; media: number; images: Set<string> };
  const empty = (): Cost => ({ bytes: 0, markup: 0, media: 0, images: new Set() });
  const nodes = new Map<string, { xml: string; path: string }>();
  const optional = new Set<string>();
  const noteParts = new Map<string, string>();
  for (const [path, roles] of parts.roles) {
    if (![...roles].some((role) => WORD_EXPANDED_PARTS.has(role))) continue;
    const xml = await archive.file(path)?.async("string");
    if (!xml) continue;
    optional.add(path);
    if (roles.has("header") || roles.has("footer")) nodes.set(path, { xml, path });
    for (const role of ["footnotes", "endnotes", "comments"]) {
      if (!roles.has(role)) continue;
      noteParts.set(role.slice(0, -1), path);
      const parser = xmlParser();
      let start = 0;
      let id = "";
      let depth = 0;
      let prefix = "";
      let suffix = "";
      parser.on("opentag", (tag) => {
        if (++depth === 1) {
          prefix = xml.slice(0, parser.position);
          suffix = `</${tag.name}>`;
        }
        if (tag.local !== role.slice(0, -1)) return;
        start = xml.lastIndexOf("<", parser.position - 1);
        id = Object.values(tag.attributes).find((attr) => attr.local === "id")?.value ?? "";
      });
      parser.on("closetag", (tag) => {
        if (tag.local === role.slice(0, -1))
          nodes.set(`${path}#${id}`, {
            xml: prefix + xml.slice(start, parser.position) + suffix,
            path,
          });
        depth--;
      });
      parser.write(xml).close();
    }
  }
  const used = new Set<string>();
  const memo = new Map<string, Cost>();
  let expandedXmlBytes = 0;
  const scan = (xml: string, path: string, chain: Set<string>, pages = 1, expand = true): Cost => {
    const cost = empty();
    const refs = new Map<string, number>();
    const headers = new Set<string>();
    const parser = xmlParser();
    const add = (key: string) => refs.set(key, (refs.get(key) ?? 0) + 1);
    parser.on("opentag", (tag) => {
      const attr = (name: string) =>
        Object.values(tag.attributes).find((a) => a.local === name)?.value ?? "";
      const note = /^(footnote|endnote|comment)Reference$/.exec(tag.local)?.[1];
      if (note && noteParts.has(note)) add(`${noteParts.get(note)}#${attr("id")}`);
      if (tag.local === "headerReference" || tag.local === "footerReference") {
        const target = parts.relationships.get(path)?.get(attr("id"));
        if (target) headers.add(target);
      }
      if (tag.local === "altChunk") cost.bytes = Infinity;
      if (tag.local !== "blip" && tag.local !== "imagedata") return;
      // VML imagedata also carries an unprefixed shape `id`; only `r:id` names the relationship.
      const relId =
        attr("embed") ||
        Object.values(tag.attributes).find(
          (a) => a.local === "id" && a.uri === WORD_RELATIONSHIP.slice(0, -1),
        )?.value;
      const target = parts.relationships.get(path)?.get(relId ?? "");
      if (target) {
        cost.media += mediaSizes.get(target) ?? OFFICE_PREVIEW_MAX_BYTES + 1;
        cost.images.add(target);
      }
    });
    parser.write(xml).close();
    for (const header of headers) refs.set(header, pages);
    if (!expand) return cost;
    for (const [key, copies] of refs) {
      const node = nodes.get(key);
      if (!node) continue;
      used.add(node.path);
      if (chain.has(key) || chain.size >= 64) {
        cost.bytes = Infinity;
        break;
      }
      let expanded = memo.get(key);
      if (!expanded) {
        expandedXmlBytes += node.xml.length * 2;
        if (expandedXmlBytes > WORD_LIMITS.expandedBytes) {
          cost.bytes = Infinity;
          break;
        }
        const own = wordXmlCost(node.xml, undefined);
        expanded = scan(node.xml, node.path, new Set([...chain, key]));
        expanded.bytes += own.bytes;
        expanded.markup += own.markup;
        memo.set(key, expanded);
      }
      cost.bytes += expanded.bytes * copies;
      cost.markup += expanded.markup * copies;
      cost.media += expanded.media * copies;
      for (const image of expanded.images) cost.images.add(image);
    }
    return cost;
  };
  const costs = new Map<string, Cost>();
  let bytes = 0;
  let markup = 0;
  let media = 0;
  // Styles may introduce a page break before each styled paragraph. The page
  // bound also includes explicit breaks and section transitions in each batch.
  let stylePageBreaks = false;
  for (const [path, roles] of parts.roles)
    if (
      roles.has("styles") &&
      /<(?:\w+:)?pageBreakBefore\b/.test((await archive.file(path)?.async("string")) ?? "")
    )
      stylePageBreaks = true;
  for (const document of documents) {
    const pages = Math.max(
      1,
      document.match(
        stylePageBreaks ? /<(?:\w+:)?p\b/g : /<(?:\w+:)?(?:br|pageBreakBefore|sectPr)\b/g,
      )?.length ?? 0,
    );
    const expanded = scan(document, "word/document.xml", new Set(), pages);
    const body = wordXmlCost(document, undefined);
    bytes += body.bytes + expanded.bytes;
    markup += body.markup + expanded.markup;
    media += expanded.media;
    costs.set(document, expanded);
  }
  for (const [path, cost] of auxiliaryCosts) {
    if (optional.has(path) && !used.has(path)) continue;
    bytes += cost.bytes;
    markup += cost.markup;
  }
  const overBudget =
    bytes > WORD_LIMITS.expandedBytes ||
    markup > WORD_LIMITS.expandedMarkup ||
    media > OFFICE_PREVIEW_MAX_BYTES;
  const truncated = (used.size > 0 && overBudget) || bytes === Infinity;
  const omitted = new Set([...optional].filter((path) => truncated || !used.has(path)));
  for (const path of omitted) archive.remove(path);
  if (truncated)
    for (const document of documents)
      costs.set(document, scan(document, "word/document.xml", new Set(), 1, false));
  // Remove relationships too: related XML is parsed even when not rendered.
  for (const [owner, refs] of parts.relationships) {
    const ids = new Set([...refs].filter(([, path]) => omitted.has(path)).map(([id]) => id));
    if (ids.size === 0) continue;
    const relPath = owner ? owner.replace(/([^/]+)$/, "_rels/$1.rels") : "_rels/.rels";
    let xml = await archive.file(relPath)?.async("string");
    if (!xml) continue;
    const removed: { start: number; end: number }[] = [];
    const parser = xmlParser();
    let start = -1;
    parser.on("opentag", (tag) => {
      if (tag.local === "Relationship" && ids.has(tag.attributes.Id?.value ?? ""))
        start = xml!.lastIndexOf("<", parser.position - 1);
    });
    parser.on("closetag", (tag) => {
      if (tag.local === "Relationship" && start >= 0) {
        removed.push({ start, end: parser.position });
        start = -1;
      }
    });
    parser.write(xml).close();
    for (const range of removed.toReversed())
      xml = xml.slice(0, range.start) + xml.slice(range.end);
    archive.file(relPath, xml);
  }
  return { costs, truncated, omitted };
}

// Stream each entry before handing it to an engine. A tiny compressed archive
// must not turn into an unbounded allocation on the UI thread.
export async function boundedArchive(
  input: Extract<OfficeWorkerRequest, { type: "open" }>,
  password?: string,
) {
  const { bytes } = input;
  const spreadsheet = input.kind === "xlsx";
  const openDocument = input.kind === "odt" || input.kind === "ods" || input.kind === "odp";
  if (bytes.byteLength > OFFICE_PREVIEW_MAX_BYTES)
    throw new PreviewError({ code: "file-too-large" });
  const { encrypted } = checkZipDirectory(bytes);
  const source = encrypted
    ? await readEncryptedOfficeArchive(bytes, password)
    : await JSZip.loadAsync(bytes).catch(() => {
        throw new PreviewError({ code: "office-invalid" });
      });
  const allEntries = Object.values(source.files);
  if (allEntries.length > 2048) throw new PreviewError({ code: "office-too-many-entries" });
  const entries = allEntries.filter((entry) => !entry.dir);
  if (
    input.kind === "docx" &&
    entries.some((entry) => entry.name.includes("\\") || entry.name.startsWith("/"))
  )
    throw new PreviewError({ code: "word-limited-archive-paths" });
  const archive = new JSZip();
  const partTypes = wordPartTypes();
  // Metadata must be bounded and classified before any payload gets a media exemption.
  if (input.kind === "docx")
    entries.sort(
      (a, b) =>
        Number(b.name === "[Content_Types].xml" || b.name.endsWith(".rels")) -
        Number(a.name === "[Content_Types].xml" || a.name.endsWith(".rels")),
    );
  const costs = new Map<string, { bytes: number; markup: number }>();
  const mediaSizes = new Map<string, number>();
  let total = 0;
  let wordAuxiliaryMarkup = 0;
  let wordInputTruncated = false;
  let word: ReturnType<typeof wordDocuments> | null = null;
  for (const entry of entries) {
    const document = input.kind === "docx" && entry.name === "word/document.xml";
    const media = input.kind === "docx" && partTypes.binary(entry.name);
    const isXmlEntry = entry.name.toLowerCase().endsWith(".xml");
    const chunks: Uint8Array[] = [];
    const sections = document ? wordSections() : null;
    let decoder: TextDecoder | undefined;
    let length = 0;
    await new Promise<void>((resolve, reject) => {
      // JSZip exposes this streaming API at runtime but omits it from its types.
      const stream = (
        entry as JSZip.JSZipObject & {
          internalStream(type: "uint8array"): JSZip.JSZipStreamHelper<Uint8Array>;
        }
      ).internalStream("uint8array");
      stream
        .on("data", (chunk: Uint8Array) => {
          total += chunk.length;
          length += chunk.length;
          if (total > (spreadsheet ? 128 * 1024 * 1024 : OFFICE_PREVIEW_MAX_BYTES)) {
            stream.pause();
            reject(new PreviewError({ code: "office-too-large-expanded" }));
            return;
          }
          try {
            if (sections) {
              decoder ??= officeXmlDecoder(chunk);
              sections.write(decoder.decode(chunk, { stream: true }));
            }
          } catch (cause) {
            stream.pause();
            reject(cause);
            return;
          }
          if (document && length > 4 * 1024 * 1024) {
            const kept = Math.max(0, chunk.length - (length - 4 * 1024 * 1024));
            if (kept) chunks.push(chunk.subarray(0, kept));
            wordInputTruncated = true;
            return;
          }
          // Media is bounded independently. Even renamed auxiliary XML must
          // stay small before the engine parses it.
          if (input.kind === "docx" && !document && !media) {
            for (const byte of chunk) if (byte === 0x3c) wordAuxiliaryMarkup++;
            if (
              length > WORD_LIMITS.auxiliaryPartBytes ||
              wordAuxiliaryMarkup > WORD_LIMITS.auxiliaryMarkup
            ) {
              stream.pause();
              reject(new PreviewError({ code: "word-limited-auxiliary-markup" }));
              return;
            }
          }
          if (
            total > (spreadsheet ? 128 * 1024 * 1024 : OFFICE_PREVIEW_MAX_BYTES) ||
            (spreadsheet && total > Math.max(bytes.byteLength * 200, 8 * 1024 * 1024)) ||
            (!document &&
              (spreadsheet || media || isXmlEntry) &&
              length > (spreadsheet ? 64 * 1024 * 1024 : 8 * 1024 * 1024))
          ) {
            stream.pause();
            reject(new PreviewError({ code: "office-too-large-expanded" }));
          } else chunks.push(chunk);
        })
        .on("error", reject)
        .on("end", resolve)
        .resume();
    });
    const content = new Uint8Array(document ? Math.min(length, 4 * 1024 * 1024) : length);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    if (document) {
      sections!.write(decoder?.decode() ?? "");
      word = wordDocuments(officeXml(content), wordInputTruncated, sections!.finish());
      archive.file(entry.name, word.documents[0]!);
    } else if (input.kind === "docx" && !media) {
      let xml = officeXml(content);
      if (entry.name === "[Content_Types].xml" || entry.name.endsWith(".rels"))
        xml = partTypes.metadata(entry.name, xml);
      else xml = inlineRuby(xml);
      const roles = partTypes.roles.get(entry.name);
      let cost = wordXmlCost(xml, roles);
      // The renderer parses related parts even when their render option is off.
      if (roles && [...roles].every((role) => WORD_DISABLED_PARTS.has(role))) continue;
      // Picture bullets come out, and their list levels keep the text bullets Word falls back to.
      if (roles?.has("numbering") && cost.pictures.length > 0) {
        for (const range of cost.pictures.toReversed())
          xml = xml.slice(0, range.start) + xml.slice(range.end);
        cost = wordXmlCost(xml, roles);
        wordInputTruncated = true;
      }
      if (
        (roles?.has("styles") &&
          (cost.bytes > WORD_LIMITS.styleBytes || cost.markup > WORD_LIMITS.styleUnits)) ||
        (roles?.has("numbering") &&
          (cost.bytes > WORD_LIMITS.numberingBytes || cost.markup > WORD_LIMITS.numberingMarkup))
      ) {
        wordInputTruncated = true;
        continue;
      }
      costs.set(entry.name, cost);
      if (roles?.size === 1 && roles.has("image") && partTypes.svg(entry.name))
        mediaSizes.set(entry.name, Math.ceil((content.length * 4) / 3));
      archive.file(entry.name, xml);
    } else {
      if (input.kind === "docx" && partTypes.roles.get(entry.name)?.has("font")) {
        continue;
      }
      if (media) mediaSizes.set(entry.name, Math.ceil((content.length * 4) / 3));
      // OpenDocument can store ciphertext in an XML part, including content.xml.
      archive.file(
        entry.name,
        !openDocument && /\.(?:xml|rels)$/i.test(entry.name) ? officeXml(content) : content,
      );
    }
  }
  if (word) {
    const expansion = await wordExpansion(archive, partTypes, mediaSizes, costs, word.documents);
    wordInputTruncated ||= expansion.truncated;
    for (const path of expansion.omitted) {
      archive.remove(path);
      costs.delete(path);
    }
    let mediaBytes = 0;
    const usedImages = new Set<string>();
    const auxiliary = [...costs.values()].reduce(
      (sum, cost) => ({ bytes: sum.bytes + cost.bytes, markup: sum.markup + cost.markup }),
      { bytes: 0, markup: 0 },
    );
    // The worker engine parses shared parts once, rather than once per legacy render batch.
    let bytes = auxiliary.bytes;
    let markup = auxiliary.markup;
    const documents: string[] = [];
    for (const document of word.documents) {
      const rawCost = wordXmlCost(document, undefined);
      const extra = expansion.costs.get(document)!;
      const cost = { bytes: rawCost.bytes + extra.bytes, markup: rawCost.markup + extra.markup };
      const images = extra.media;
      const batchImages = new Set(extra.images);
      if (
        bytes + cost.bytes > WORD_LIMITS.expandedBytes ||
        markup + cost.markup > WORD_LIMITS.expandedMarkup ||
        mediaBytes + images > OFFICE_PREVIEW_MAX_BYTES
      )
        break;
      bytes += cost.bytes;
      markup += cost.markup;
      mediaBytes += images;
      for (const path of batchImages) usedImages.add(path);
      documents.push(document);
    }
    if (documents.length === 0) throw new PreviewError({ code: "word-limited-expanded-markup" });
    word.truncated ||= wordInputTruncated || documents.length < word.documents.length;
    word.documents = documents;
    for (const path of mediaSizes.keys()) if (!usedImages.has(path)) archive.remove(path);
    archive.file("word/document.xml", documents[0]!);
  }
  const workbook = input.kind === "xlsx" ? await boundWorkbook(archive) : undefined;
  return { archive, word, workbook };
}

async function readEncryptedOfficeArchive(bytes: ArrayBuffer, password?: string) {
  const archive = new JSZip();
  const files = await boundedZip(bytes, OFFICE_PREVIEW_MAX_BYTES, { password });
  for (const [path, file] of files) {
    if (!file.directory) archive.file(path, file.bytes, { createFolders: false });
  }
  return archive;
}

export async function prepareOffice(
  bytes: ArrayBuffer,
  kind: Extract<OfficeWorkerRequest, { type: "open" }>["kind"],
  password?: string,
) {
  const result = await boundedArchive({ type: "open", kind, bytes }, password);
  const root =
    kind === "docx"
      ? "word/document.xml"
      : kind === "xlsx"
        ? "xl/workbook.xml"
        : "ppt/presentation.xml";
  if (!result.archive.file(root)) throw new PreviewError({ code: "office-not-open-xml" });
  if (result.word) {
    const references = new Map<string, string>();
    const relationships = xmlParser();
    relationships.on("opentag", (tag) => {
      if (tag.local !== "Relationship") return;
      const target = tag.attributes.Target?.value ?? "";
      if (isExternalWordTarget(tag.attributes.TargetMode?.value ?? "", target)) return;
      const type = tag.attributes.Type?.value ?? "";
      const path = resolveWordTarget("word/", target);
      if (path && result.archive.file(path))
        references.set(tag.attributes.Id?.value ?? "", type.slice(type.lastIndexOf("/") + 1));
    });
    const relationshipXml = await result.archive
      .file("word/_rels/document.xml.rels")
      ?.async("string");
    if (relationshipXml) relationships.write(relationshipXml).close();
    let xml = inlineRuby(joinWordBatches(result.word.documents));
    const removed: { start: number; end: number }[] = [];
    const parser = xmlParser();
    let start = -1;
    // Bounded parts can be omitted; dangling story references otherwise reject the entire body in the engine.
    parser.on("opentag", (tag) => {
      if (tag.local !== "headerReference" && tag.local !== "footerReference") return;
      const id = Object.values(tag.attributes).find((attr) => attr.local === "id")?.value ?? "";
      if (references.get(id) !== tag.local.replace("Reference", ""))
        start = xml.lastIndexOf("<", parser.position - 1);
    });
    parser.on("closetag", (tag) => {
      if (start >= 0 && (tag.local === "headerReference" || tag.local === "footerReference")) {
        removed.push({ start, end: parser.position });
        start = -1;
      }
    });
    parser.write(xml).close();
    for (const range of removed.toReversed())
      xml = xml.slice(0, range.start) + xml.slice(range.end);
    result.archive.file(root, xml);
  }
  return {
    bytes: await result.archive.generateAsync({ type: "arraybuffer", compression: "STORE" }),
    truncated:
      result.word?.truncated || result.workbook?.sheets.some((sheet) => sheet.truncated) || false,
    view: result.workbook && {
      hiddenGridlines: result.workbook.sheets.flatMap((sheet, index) =>
        sheet.gridlines ? [] : [index],
      ),
      themeFonts: result.workbook.themeFonts,
    },
  };
}

function joinWordBatches(documents: string[]) {
  let prefix = "";
  let suffix = "";
  let section = "";
  const bodies: string[] = [];
  for (const xml of documents) {
    const parser = xmlParser();
    let depth = 0;
    let start = 0;
    let end = 0;
    let sectionStart = 0;
    parser.on("opentag", (tag) => {
      depth++;
      if (depth === 2 && tag.local === "body") {
        start = parser.position;
        if (!prefix) prefix = xml.slice(0, start);
      }
      if (depth === 3 && tag.local === "sectPr")
        sectionStart = xml.lastIndexOf("<", parser.position - 1);
    });
    parser.on("closetag", (tag) => {
      if (depth === 2 && tag.local === "body") {
        end = xml.lastIndexOf("<", parser.position - 1);
        suffix = xml.slice(end);
      }
      depth--;
    });
    parser.write(xml).close();
    bodies.push(xml.slice(start, sectionStart || end));
    section = sectionStart ? xml.slice(sectionStart, end) : "";
  }
  return prefix + bodies.join("") + section + suffix;
}
