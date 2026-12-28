import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import { prepareOffice } from "./officeArchive";
import { unlockOpenDocument } from "./openDocumentEncryption";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const V = 'xmlns:v="urn:schemas-microsoft-com:vml"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const relationship = (type: string, target: string) =>
  `<Relationship Id="${type}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const paragraph = (text: string, properties = "") =>
  `<w:p>${properties}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

async function wordFile(
  body: string,
  parts: Partial<Record<"styles" | "numbering" | "header" | "footer" | "footnotes", string>> = {},
  section = "",
  extraRels = "",
  extraParts: Record<string, string> = {},
) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="svg" ContentType="image/svg+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", "word/document.xml")}</Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${Object.keys(
      parts,
    )
      .map((part) => relationship(part, `${part}.xml`))
      .join("")}${extraRels}</Relationships>`,
  );
  for (const [part, xml] of Object.entries(parts)) zip.file(`word/${part}.xml`, xml);
  for (const [path, xml] of Object.entries(extraParts)) zip.file(path, xml);
  zip.file(
    "word/document.xml",
    `<w:document ${W} ${V} ${R}><w:body>${body}<w:sectPr>${section}<w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`,
  );
  return zip.generateAsync({ type: "arraybuffer" });
}

async function prepared(bytes: ArrayBuffer) {
  const result = await prepareOffice(bytes, "docx");
  const zip = await JSZip.loadAsync(result.bytes);
  return { truncated: result.truncated, part: (path: string) => zip.file(path)?.async("string") };
}

// regression: the budgets sized for a main-thread renderer cut ordinary documents short.
describe("Word preview limits", () => {
  it("keeps a document whose table follows a long one", async () => {
    const rows = Array.from(
      { length: 500 },
      (_, row) =>
        `<w:tr>${Array.from({ length: 5 }, (_, cell) => `<w:tc>${paragraph(`r${row}c${cell}`)}</w:tc>`).join("")}</w:tr>`,
    ).join("");
    const result = await prepared(
      await wordFile(`<w:tbl>${rows}</w:tbl>${paragraph("After the table")}`),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("After the table");
  });

  it("keeps the list and style definitions of a long document", async () => {
    const levels = Array.from(
      { length: 9 },
      (_, level) =>
        `<w:lvl w:ilvl="${level}"><w:numFmt w:val="decimal"/><w:lvlText w:val="%${level + 1}."/></w:lvl>`,
    ).join("");
    const numbering = `<w:numbering ${W}>${Array.from({ length: 60 }, (_, list) => `<w:abstractNum w:abstractNumId="${list}">${levels}</w:abstractNum>`).join("")}${Array.from({ length: 60 }, (_, list) => `<w:num w:numId="${list + 1}"><w:abstractNumId w:val="${list}"/></w:num>`).join("")}</w:numbering>`;
    const styles = `<w:styles ${W}>${Array.from(
      { length: 1_500 },
      (_, style) =>
        `<w:style w:type="paragraph" w:styleId="S${style}">${style % 10 ? `<w:basedOn w:val="S${style - 1}"/>` : ""}<w:pPr><w:spacing w:after="${style}"/></w:pPr><w:rPr><w:sz w:val="22"/></w:rPr></w:style>`,
    ).join("")}</w:styles>`;
    const result = await prepared(
      await wordFile(
        Array.from({ length: 6_000 }, (_, index) =>
          paragraph(
            `Item ${index}`,
            `<w:pPr><w:pStyle w:val="S${index % 1_500}"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${(index % 60) + 1}"/></w:numPr></w:pPr>`,
          ),
        ).join(""),
        { styles, numbering },
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/numbering.xml")).toBe(numbering);
    expect(await result.part("word/styles.xml")).toBe(styles);
    expect(await result.part("word/document.xml")).toContain("Item 5999");
  });

  it("keeps the lists of a document with picture bullets, with their text bullets", async () => {
    const picture = `<w:numPicBullet w:numPicBulletId="0"><w:pict><v:shape style="width:9pt;height:9pt"><v:imagedata r:id="rId1"/></v:shape></w:pict></w:numPicBullet>`;
    const pictured = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="\uf0b7"/><w:lvlPicBulletId w:val="0"/></w:lvl></w:abstractNum>`;
    const numbered = `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>`;
    const lists = `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>`;
    const result = await prepared(
      await wordFile(paragraph("Item", `<w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>`), {
        numbering: `<w:numbering ${W} ${V} ${R}>${picture}${pictured}${numbered}${lists}</w:numbering>`,
      }),
    );
    expect(await result.part("word/numbering.xml")).toBe(
      `<w:numbering ${W} ${V} ${R}>${pictured.replace('<w:lvlPicBulletId w:val="0"/>', "")}${numbered}${lists}</w:numbering>`,
    );
  });

  const text = "x".repeat(140_000);
  it.each([
    ["on its own", `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`],
    [
      "after an empty paragraph in a text box",
      `<w:p><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p/></w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:t>${text}</w:t></w:r></w:p>`,
    ],
    ["written as CDATA", `<w:p><w:r><w:t><![CDATA[${text}]]></w:t></w:r></w:p>`],
  ])("stops before a paragraph too long to lay out %s", async (_, long) => {
    const result = await prepared(
      await wordFile(paragraph("Kept") + long + paragraph("Not reached")),
    );
    expect(result.truncated).toBe(true);
    const document = await result.part("word/document.xml");
    expect(document).toContain("Kept");
    expect(document).not.toContain("Not reached");
  });

  it("counts only the text a paragraph lays out", async () => {
    const formatted = `<w:p>${" ".repeat(140_000)}<w:r><w:instrText>${"x".repeat(140_000)}</w:instrText></w:r><w:r><w:t>${"x".repeat(40_000)}</w:t></w:r></w:p>`;
    const result = await prepared(await wordFile(formatted + paragraph("After")));
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("After");
  });

  it("keeps a long header", async () => {
    const header = `<w:hdr ${W}>${Array.from({ length: 3_000 }, (_, line) => paragraph(`Header line ${line}`)).join("")}</w:hdr>`;
    const footer = `<w:ftr ${W}>${paragraph("Footer")}</w:ftr>`;
    const footnotes = `<w:footnotes ${W}><w:footnote w:id="1">${paragraph("Note")}</w:footnote></w:footnotes>`;
    const result = await prepared(
      await wordFile(
        `<w:p><w:r><w:t>Body</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
        { header, footer, footnotes },
        `<w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/header.xml")).toBe(header);
    expect(await result.part("word/footer.xml")).toBe(footer);
    expect(await result.part("word/footnotes.xml")).toBe(footnotes);
    expect(await result.part("word/document.xml")).toContain("Body");
  });

  it("drops a malformed external hyperlink relationship while keeping body text", async () => {
    const result = await prepared(
      await wordFile(
        paragraph("Body text"),
        {},
        "",
        `<Relationship Id="badLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="http://[placeholder]/" TargetMode="External"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("Body text");
    expect(await result.part("word/_rels/document.xml.rels")).not.toContain("badLink");
  });

  it("keeps a document with an embedded SVG image", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const body = `${paragraph("Before")}<w:p><w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:embed="image"/></w:drawing></w:r></w:p>`;
    const result = await prepared(
      await wordFile(body, {}, "", relationship("image", "media/image1.svg"), {
        "word/media/image1.svg": svg,
      }),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("Before");
    expect(await result.part("word/media/image1.svg")).toBe(svg);
  });

  it("keeps a VML picture whose imagedata carries a shape id before r:id", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const body = `<w:p><w:r><w:pict><v:shape><v:imagedata id="_x0000_i1025" r:id="image"/></v:shape></w:pict></w:r></w:p>`;
    const result = await prepared(
      await wordFile(body, {}, "", relationship("image", "media/image1.svg"), {
        "word/media/image1.svg": svg,
      }),
    );
    expect(await result.part("word/media/image1.svg")).toBe(svg);
  });
});

describe("Word phonetic guides", () => {
  const ruby = (base: string, guide: string) =>
    `<w:ruby><w:rubyPr><w:rubyAlign w:val="center"/></w:rubyPr><w:rt><w:r><w:rPr><w:sz w:val="10"/></w:rPr><w:t>${guide}</w:t></w:r></w:rt><w:rubyBase><w:r><w:rPr><w:b/></w:rPr><w:t>${base}</w:t></w:r></w:rubyBase></w:ruby>`;
  const texts = (xml = "") => [...xml.matchAll(/<w:t\b[^>]*>([^<]*)/g)].map((match) => match[1]);

  it("keeps annotated text, with its guide after it, in the body and in a header", async () => {
    const annotated = `<w:p><w:r><w:t>前</w:t></w:r><w:r><w:rPr><w:i/></w:rPr>${ruby("漢字", "かんじ")}<w:t>の</w:t></w:r><w:r>${ruby("東京", "とうきょう")}</w:r></w:p>`;
    const result = await prepared(
      await wordFile(
        annotated,
        { header: `<w:hdr ${W}>${annotated}</w:hdr>` },
        `<w:headerReference w:type="default" r:id="header"/>`,
      ),
    );
    expect(result.truncated).toBe(false);
    for (const part of ["word/document.xml", "word/header.xml"]) {
      const xml = await result.part(part);
      expect(texts(xml)).toEqual(["前", "漢字", "（かんじ）", "の", "東京", "（とうきょう）"]);
      expect(xml).not.toContain("w:ruby");
      // The rest of the run that held the guide keeps its formatting.
      expect(xml).toContain("<w:r><w:rPr><w:i/></w:rPr><w:t>の</w:t></w:r>");
    }
  });

  it("keeps annotated text whose guide is empty or missing", async () => {
    const base = `<w:rubyBase><w:r><w:t>漢字</w:t></w:r></w:rubyBase>`;
    const result = await prepared(
      await wordFile(
        `<w:p><w:r><w:ruby><w:rt/>${base}</w:ruby></w:r><w:r><w:ruby><w:rt><w:r><w:t/></w:r></w:rt>${base}</w:ruby></w:r><w:r><w:ruby>${base}<w:rubyBase/></w:ruby></w:r><w:r><w:ruby/></w:r></w:p>`,
      ),
    );
    expect(texts(await result.part("word/document.xml"))).toEqual(["漢字", "漢字", "漢字"]);
  });
});

describe("Word relationship targets", () => {
  it.each([" https://", "\\\\my server\\share"])(
    "drops untrimmed or UNC hyperlink relationships without failing (%s)",
    async (target) => {
      const result = await prepared(
        await wordFile(
          paragraph("Body text"),
          {},
          "",
          `<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${target}"/>`,
        ),
      );
      expect(result.truncated).toBe(false);
      expect(await result.part("word/document.xml")).toContain("Body text");
      expect(await result.part("word/_rels/document.xml.rels")).not.toContain("rId9");
    },
  );

  it.each([
    ["header 1.xml", "word/header 1.xml"],
    ["/word/header 1.xml", "word/header 1.xml"],
    ["%2E%2E/word/header 1.xml", "word/header 1.xml"],
  ])("keeps header references whose literal ZIP path matches %s", async (target, zipPath) => {
    const result = await prepared(
      await wordFile(
        paragraph("Body text"),
        {},
        '<w:headerReference w:type="default" r:id="hdr"/>',
        `<Relationship Id="hdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="${target}"/>`,
        { [zipPath]: `<w:hdr ${W}>${paragraph("Header text")}</w:hdr>` },
      ),
    );
    expect(result.truncated).toBe(false);
    expect(await result.part("word/document.xml")).toContain("<w:headerReference");
    expect(await result.part(zipPath)).toContain("Header text");
  });

  it("rejects %2e-encoded parent traversal aliasing word/document.xml", async () => {
    await expect(
      prepareOffice(
        await wordFile(
          paragraph("Body text"),
          {},
          "",
          `<Relationship Id="hdr" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="%2e%2e/word/document.xml"/>`,
        ),
        "docx",
      ),
    ).rejects.toMatchObject({ code: "word-limited-aliased-part" });
  });
});

async function workbookFile(
  target: string,
  sheetPath: string,
  extraRels = "",
  targetMode = "Internal",
  worksheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>`,
  sharedStrings?: string,
) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationship("officeDocument", "xl/workbook.xml")}</Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${R}><sheets><sheet name="Sample" sheetId="1" r:id="sheet"/></sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="sheet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${target}" TargetMode="${targetMode}"/>${extraRels}</Relationships>`,
  );
  zip.file(sheetPath, worksheet);
  if (sharedStrings !== undefined) zip.file("xl/sharedStrings.xml", sharedStrings);
  return zip.generateAsync({ type: "arraybuffer" });
}

describe("Workbook relationship targets", () => {
  it.each(["sheet 1.xml", "sheet%201.xml", "sheet#1.xml"])(
    "prepares a worksheet whose ZIP name matches its target literally (%s)",
    async (name) => {
      const result = await prepareOffice(
        await workbookFile(`worksheets/${name}`, `xl/worksheets/${name}`),
        "xlsx",
      );
      const zip = await JSZip.loadAsync(result.bytes);
      expect(result.truncated).toBe(false);
      expect(await zip.file(`xl/worksheets/${name}`)?.async("string")).toContain("42");
    },
  );

  it("refuses a worksheet whose relationship is external", async () => {
    await expect(
      prepareOffice(
        await workbookFile("worksheets/sheet2.xml", "xl/worksheets/sheet2.xml", "", "External"),
        "xlsx",
      ),
    ).rejects.toMatchObject({ code: "workbook-sheet-count" });
  });

  it("handles a malformed external relationship in workbook relationships", async () => {
    const result = await prepareOffice(
      await workbookFile(
        "worksheets/sheet1.xml",
        "xl/worksheets/sheet1.xml",
        `<Relationship Id="ext" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLinkPath" Target="http://[placeholder]/" TargetMode="External"/>`,
      ),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file("xl/worksheets/sheet1.xml")?.async("string")).toContain("42");
  });
});

describe("Workbook parts the engine picks", () => {
  const far = "worksheets/far.xml";
  const relation = (type: string, target: string, id: string, extra = "") =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" ${extra} Target="${target}"/>`;
  const prepare = async (edit: (zip: JSZip) => void, extraRels = "") => {
    const target = "worksheets/sheet1.xml";
    const zip = await JSZip.loadAsync(
      await workbookFile(target, `xl/${target}`, extraRels, "Internal"),
    );
    edit(zip);
    const result = await prepareOffice(await zip.generateAsync({ type: "arraybuffer" }), "xlsx");
    return JSZip.loadAsync(result.bytes);
  };

  it("drops prefixed relationship attributes, which could name an unchecked sheet", async () => {
    const rels = "xl/_rels/workbook.xml.rels";
    const zip = await prepare((source) => {
      source.file(
        rels,
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships" xmlns:q="urn:other">${relation("worksheet", "worksheets/sheet1.xml", "sheet", `q:Target="${far}" xmlns:Target="${far}" q:Id="other" q:Type="other"`)}</Relationships>`,
      );
      source.file(`xl/${far}`, "<worksheet/>");
    });
    const xml = await zip.file(rels)?.async("string");
    expect(xml).toContain('Target="worksheets/sheet1.xml"');
    expect(xml).not.toMatch(/far|other"[ /]/);
  });

  it("opens a sheet that declares the relationship prefix itself, as openpyxl writes it", async () => {
    const zip = await prepare((source) =>
      source.file(
        "xl/workbook.xml",
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet ${R} name="Sample" sheetId="1" state="visible" r:id="sheet"/></sheets></workbook>`,
      ),
    );
    expect(await zip.file("xl/workbook.xml")?.async("string")).toContain('r:id="sheet"');
  });

  it.each([
    [
      "two shared string parts",
      relation("sharedStrings", "a.xml", "a") + relation("sharedStrings", "b.xml", "b"),
    ],
    ["one id twice", relation("worksheet", far, "sheet")],
  ])("refuses a workbook with %s", async (_, extraRels) => {
    await expect(prepare(() => {}, extraRels)).rejects.toMatchObject({
      code: "workbook-structure",
    });
  });

  it.each(["<si><t>a<t>b</t>c</t></si>", "<si><t>a</t><si><t>b</t></si></si>"])(
    "refuses shared strings that nest: %s",
    async (strings) => {
      await expect(
        prepare(
          (source) => source.file("xl/sharedStrings.xml", `<sst>${strings}</sst>`),
          relation("sharedStrings", "sharedStrings.xml", "a"),
        ),
      ).rejects.toMatchObject({ code: "workbook-structure" });
    },
  );
});

describe("Worksheet bounding", () => {
  it.each([
    ["Transitional", "", ' xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'],
    ["Strict", "x:", ' xmlns:x="http://purl.oclc.org/ooxml/spreadsheetml/main"'],
    ["un-namespaced", "", ""],
  ])("omits shared and inline phonetic runs in %s XML", async (_, p, namespace) => {
    const run = `<${p}rPh sb="0"\r\n eb="2"><${p}t>カンジ🐈</${p}t></${p}rPh>`;
    const emptyRun = `<${p}rPh sb="0" eb="2"/>`;
    const markup = `<${p}t xml:space="preserve"> 漢😀 </${p}t><!-- <rPh/> --><${p}t><![CDATA[<rPh><t>literal</t></rPh>]]>&lt;rPh&gt;字</${p}t>`;
    const foreign = `<other:rPh><other:t>foreign</other:t></other:rPh>`;
    const controls = `${foreign}<${p}phoneticPr fontId="0"/>`;
    const strings = (content: string) =>
      `<${p}sst${namespace} xmlns:other="urn:other"><${p}si>${content}</${p}si><${p}si><${p}t>次</${p}t></${p}si></${p}sst>`;
    const sheet = (content: string) =>
      `<${p}worksheet${namespace} xmlns:other="urn:other"><${p}sheetData><${p}row r="1"><${p}c r="A1" t="s"><${p}v>0</${p}v></${p}c><${p}c r="B1" t="inlineStr"><${p}is>${content}</${p}is></${p}c></${p}row></${p}sheetData></${p}worksheet>`;
    const target = "worksheets/sheet1.xml";
    const path = `xl/${target}`;
    const original = markup + run + emptyRun + run + controls;
    const result = await prepareOffice(
      await workbookFile(target, path, "", "Internal", sheet(original), strings(original)),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file("xl/sharedStrings.xml")?.async("string")).toBe(
      strings(markup + controls.replace(foreign, "")),
    );
    expect(await zip.file(path)?.async("string")).toBe(
      sheet(markup + controls.replace(foreign, "")),
    );
  });

  it("counts displayed text against the shared and inline string limits", async () => {
    const visible = "字".repeat(4094) + "😀";
    const text = `<t>${visible}</t><rPh sb="0" eb="2"><t>読み</t></rPh>`;
    const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is>${text}</is></c></row></sheetData></worksheet>`;
    const target = "worksheets/sheet1.xml";
    const result = await prepareOffice(
      await workbookFile(
        target,
        `xl/${target}`,
        "",
        "Internal",
        sheet,
        `<sst><si>${text}</si></sst>`,
      ),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file(`xl/${target}`)?.async("string")).toBe(
      sheet.replace(text, `<t>${visible}</t>`),
    );
  });

  it("opens a worksheet with form control and OLE anchors, without the anchors", async () => {
    const transitional = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    const strict = "http://purl.oclc.org/ooxml/spreadsheetml/main";
    const anchor = `<anchor moveWithCells="1"><from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></from><to><xdr:col>2</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></to></anchor>`;
    const worksheet = `<worksheet xmlns="${transitional}" ${R} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">
      <sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Buy milk</t></is></c><c r="B1"><v>42</v></c></row></sheetData>
      <oleObjects><mc:AlternateContent><mc:Choice Requires="x14"><oleObject progId="Package" shapeId="1026" r:id="rId4"><objectPr>${anchor}</objectPr></oleObject></mc:Choice></mc:AlternateContent></oleObjects>
      <controls><mc:AlternateContent><mc:Choice Requires="x14"><control shapeId="1025" r:id="rId3" name="Check Box 1"><controlPr>${anchor}</controlPr></control></mc:Choice></mc:AlternateContent></controls>
    </worksheet>`;
    const target = "worksheets/sheet1.xml";
    const sheetPath = `xl/${target}`;
    const file = (xml: string) => workbookFile(target, sheetPath, "", "Internal", xml);
    const result = await prepareOffice(await file(worksheet), "xlsx");
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(false);
    expect(await zip.file(sheetPath)?.async("string")).toBe(
      worksheet.replaceAll(/<mc:AlternateContent>.*<\/mc:AlternateContent>/g, ""),
    );

    for (const namespace of [transitional, strict, ""]) {
      const xmlns = namespace ? ` xmlns="${namespace}"` : "";
      const invalid = `<worksheet${xmlns}><sheetData/><row r="1"/></worksheet>`;
      await expect(prepareOffice(await file(invalid), "xlsx")).rejects.toMatchObject({
        code: "workbook-structure",
      });
    }
  });

  // The engine matches element names without their namespace, wherever they stand.
  describe("rows and cells the engine reads but Excel does not", () => {
    const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    const open = async (content: string) => {
      const target = "worksheets/sheet1.xml";
      const result = await prepareOffice(
        await workbookFile(
          target,
          `xl/${target}`,
          "",
          "Internal",
          `<worksheet ${main} xmlns:x="urn:other" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing">${content}</worksheet>`,
        ),
        "xlsx",
      );
      const zip = await JSZip.loadAsync(result.bytes);
      return (await zip.file(`xl/${target}`)?.async("string")) ?? "";
    };
    const real = '<row r="1"><c r="A1"><v>42</v></c></row>';

    it("drops more cells than the limit in another namespace", async () => {
      const cells = "<x:c><x:v>1</x:v></x:c>".repeat(1_000);
      const xml = await open(
        `<x:sheetData>${`<x:row>${cells}</x:row>`.repeat(2_100)}</x:sheetData><sheetData>${real}</sheetData>`,
      );
      expect(xml).not.toContain("x:c");
      expect(xml).toContain(`<sheetData>${real}</sheetData>`);
    });

    it.each([
      [
        "row in the data",
        `<sheetData>${real}<x:row r="1000000"><x:c r="A1000000"/></x:row></sheetData>`,
      ],
      [
        "cell in a row",
        `<sheetData><row r="1"><c r="A1"><v>42</v></c><x:c r="XFD1"/></row></sheetData>`,
      ],
      ["row in an anchor", `<sheetData>${real}</sheetData><from><xdr:row r="1000000"/></from>`],
      [
        "column",
        `<cols><x:col min="1" max="16384" width="50"/></cols><sheetData>${real}</sheetData>`,
      ],
      [
        "merge",
        `<sheetData>${real}</sheetData><mergeCells><x:mergeCell ref="A1:A1000000"/></mergeCells>`,
      ],
      ["dimension", `<x:dimension ref="A1:A1000000"/><sheetData>${real}</sheetData>`],
    ])("drops a far %s in another namespace", async (_, content) => {
      const xml = await open(content);
      expect(xml).toContain(real);
      expect(xml).not.toMatch(/<(?:x|xdr):/);
    });

    it("bounds a merge whose prefix has a hyphen", async () => {
      const xml = await open(
        `<sheetData>${real}</sheetData><a-b:mergeCells xmlns:a-b="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><a-b:mergeCell ref="A1:A1000000"/></a-b:mergeCells>`,
      );
      expect(xml).not.toContain("A1000000");
    });

    it("drops long cell text in another namespace", async () => {
      const long = "a".repeat(3_000_000);
      const xml = await open(
        `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><x:t>${long}</x:t><t>kept</t></is></c></row></sheetData>`,
      );
      expect(xml).toContain("<is><t>kept</t></is>");
      expect(xml.length).toBeLessThan(1_000);
    });

    it.each([
      [
        "row",
        `<sheetData><row x:r="1000000" xmlns:r="1000000" r="1"><c r="A1"><v>42</v></c></row></sheetData>`,
      ],
      [
        "cell",
        `<sheetData><row r="1"><c x:r="C1000000" xmlns:r="C1000000" r="A1"><v>42</v></c></row></sheetData>`,
      ],
      [
        "cell without its own",
        `<sheetData><row r="1"><c x:r="C1000000"><v>42</v></c></row></sheetData>`,
      ],
      [
        "merge",
        `<sheetData>${real}</sheetData><mergeCells><mergeCell x:ref="A1:B1000000" xmlns:ref="A1:B1000000" ref="A1:B2"/></mergeCells>`,
      ],
      [
        "column",
        `<cols><col x:max="1000000" xmlns:max="1000000" min="1" max="2" width="9"/></cols><sheetData>${real}</sheetData>`,
      ],
    ])("drops the far place a %s takes from a prefixed attribute", async (_, content) => {
      const xml = await open(content);
      expect(xml).toContain("<v>42</v>");
      expect(xml).not.toContain("1000000");
    });

    it("counts a shared string only where the engine reads one", async () => {
      const cells = Array.from(
        { length: 400 },
        (_, index) => `<row r="${index + 1}"><c r="A${index + 1}" x:t="s"><v>0</v></c></row>`,
      ).join("");
      const xml = await open(`<sheetData>${cells}</sheetData>`);
      expect(xml).not.toContain('t="s"');
    });

    it("keeps what Excel writes with prefixes of its own", async () => {
      const row =
        '<row r="1" spans="1:1"><c r="A1" t="inlineStr"><is><t xml:space="preserve"> a &lt; "b" </t></is></c></row>';
      const link = `<hyperlinks><hyperlink ref="A1" ${R} r:id="rId1" tooltip="a &amp; &quot;b&quot;"/></hyperlinks>`;
      const xml = await open(
        `<sheetData>${row.replace(">", ' xmlns:x14ac="urn:ac" x14ac:dyDescent="0.25">')}</sheetData>${link}`,
      );
      expect(xml).toContain(`<sheetData>${row}</sheetData>${link}`);
    });

    it("counts the longest of the texts a cell holds", async () => {
      const xml = await open(
        `<sheetData><row r="1"><c r="A1" t="str"><v>${"a".repeat(32_000)}</v><is><t>a</t></is></c></row></sheetData>`,
      );
      expect(xml.length).toBeLessThan(6_000);
    });

    it.each([
      [
        "with a text inside a text",
        `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a<t>b</t>c</t></is></c></row></sheetData>`,
      ],
      ["outside the data", `<sheetData>${real}</sheetData><other>${real}</other>`],
      ["without a row outside the data", `<sheetData>${real}</sheetData><a><b><c r="A1"/></b></a>`],
      ["in a second data element", `<sheetData>${real}</sheetData><sheetData>${real}</sheetData>`],
    ])("refuses rows %s", async (_, content) => {
      await expect(open(content)).rejects.toMatchObject({ code: "workbook-structure" });
    });
  });

  it("cuts a long cell before an emoji it cannot hold whole", async () => {
    const family = "👨‍👩‍👧‍👦";
    const text = "a".repeat(4096 - 3) + family + "tail";
    const target = "worksheets/sheet1.xml";
    const worksheet = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData></worksheet>`;
    const result = await prepareOffice(
      await workbookFile(target, `xl/${target}`, "", "Internal", worksheet),
      "xlsx",
    );
    const zip = await JSZip.loadAsync(result.bytes);
    expect(result.truncated).toBe(true);
    expect(await zip.file(`xl/${target}`)?.async("string")).toContain(
      `<t>${"a".repeat(4096 - 3)}</t>`,
    );
  });
});

describe("Case-insensitive XML size limits", () => {
  it("rejects uppercase .XML entries exceeding 8 MiB in office archives", async () => {
    const zip = new JSZip();
    zip.file("ppt/slides/slide1.XML", new Uint8Array(8 * 1024 * 1024 + 1));
    const bytes = await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" });
    await expect(prepareOffice(bytes, "pptx")).rejects.toMatchObject({
      code: "office-too-large-expanded",
    });
  });

  it("rejects uppercase .XML entries exceeding 8 MiB in encrypted OpenDocument manifests", async () => {
    const zip = new JSZip();
    const manifestXml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">` +
      `<manifest:file-entry manifest:full-path="content.XML" manifest:size="${8 * 1024 * 1024 + 1}">` +
      `<manifest:encryption-data manifest:checksum-type="SHA1/1K" manifest:checksum="AAAAAAAAAAAAAAAAAAAAAAAAAAA=">` +
      `<manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" manifest:initialisation-vector="AAAAAAAAAAAAAAAAAAAAAA=="/>` +
      `<manifest:key-derivation manifest:key-derivation-name="PBKDF2" manifest:iteration-count="1" manifest:salt="AAAAAAAAAAAAAAAAAAAAAA=="/>` +
      `</manifest:encryption-data>` +
      `</manifest:file-entry>` +
      `</manifest:manifest>`;
    zip.file("META-INF/manifest.xml", manifestXml);
    await expect(unlockOpenDocument(zip, "open me")).rejects.toMatchObject({
      code: "office-too-large-expanded",
    });
  });
});
