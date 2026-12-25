import JSZip from "jszip";
import { initWasm, openPresentation } from "@betteroffice/pptx";
import { expect, it } from "vite-plus/test";
import { slideFonts } from "./slide-fonts";
import { deckText } from "./slide-text";

const namespaces =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

function relationships(type: string, target: string) {
  return `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`;
}

/** A one-slide deck whose text box has one paragraph per run, each in its own family. */
async function deck(runs: readonly { text: string; family: string }[]) {
  const paragraphs = runs
    .map(
      (run) =>
        `<a:p><a:r><a:rPr lang="en-US" sz="2400"><a:latin typeface="${run.family}"/></a:rPr><a:t>${run.text}</a:t></a:r></a:p>`,
    )
    .join("");

  return new JSZip()
    .file(
      "[Content_Types].xml",
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
    )
    .file("_rels/.rels", relationships("officeDocument", "ppt/presentation.xml"))
    .file(
      "ppt/presentation.xml",
      `<p:presentation ${namespaces}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
    )
    .file("ppt/_rels/presentation.xml.rels", relationships("slide", "slides/slide1.xml"))
    .file(
      "ppt/slides/slide1.xml",
      `<p:sld ${namespaces}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="457200"/><a:ext cx="8229600" cy="2000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr/>${paragraphs}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    )
    .generateAsync({ type: "uint8array" });
}

it("lays slide text out with heavy stand-ins and script fallbacks, and draws text no bundled face covers whole", async () => {
  await initWasm();
  const bytes = await deck([
    { text: "Plain", family: "Arial" },
    { text: "Heavy", family: "Arial Black" },
    { text: "日本語のテキスト", family: "Times New Roman" },
    { text: "ภาษาไทย", family: "Arial" },
  ]);
  const handle = openPresentation(bytes);
  const fonts = slideFonts(handle, document.fonts);

  await fonts.load(deckText(bytes, handle.snapshot()));

  const frame = await fonts.layout(0);
  const [plain, heavy, japanese, thai] = frame.primitives.flatMap((primitive) =>
    primitive.kind === "textBox" ? primitive.lines.flatMap((line) => line.runs) : [],
  );

  // Arial Black's only stand-in is a bold face, which its regular text draws with rather than Arial's.
  expect(heavy?.fontFamily).not.toBe(plain?.fontFamily);
  expect(plain?.glyphs).toHaveLength(5);
  expect(japanese?.fontFamily).not.toBe(plain?.fontFamily);
  expect(japanese?.glyphs.length).toBeGreaterThan(0);
  expect(japanese?.glyphs.some((glyph) => glyph.glyphId === 0)).toBe(false);
  expect(thai?.text).toBe("ภาษาไทย");
  expect(thai?.glyphs).toEqual([]);
});

it("loads the fallback face of a script that only a chart draws", async () => {
  await initWasm();
  const source = await JSZip.loadAsync(await deck([{ text: "Sales", family: "Arial" }]));
  const types = await source.file("[Content_Types].xml")!.async("string");
  const slide = await source.file("ppt/slides/slide1.xml")!.async("string");
  const points = (tag: string, values: readonly string[]) =>
    `<c:${tag}><c:ptCount val="${values.length}"/>${values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join("")}</c:${tag}>`;
  const bytes = await source
    .file(
      "[Content_Types].xml",
      types.replace(
        "</Types>",
        '<Override PartName="/ppt/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>',
      ),
    )
    .file("ppt/slides/_rels/slide1.xml.rels", relationships("chart", "../charts/chart1.xml"))
    .file(
      "ppt/slides/slide1.xml",
      slide.replace(
        "</p:spTree>",
        '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="457200" y="2500000"/><a:ext cx="6000000" cy="2500000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/></a:graphicData></a:graphic></p:graphicFrame></p:spTree>',
      ),
    )
    .file(
      "ppt/charts/chart1.xml",
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ${namespaces}><c:chart><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/><c:cat><c:strRef><c:f>\uc2dc\ud2b8!A1:A2</c:f>${points("strCache", ["ひがし", "にし"])}</c:strRef></c:cat><c:val><c:numRef><c:f>Sheet!B1:B2</c:f>${points("numCache", ["1", "2"])}</c:numRef></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>`,
    )
    .generateAsync({ type: "uint8array" });

  // The Hangul sheet name is in a formula, which no chart draws.
  expect(deckText(bytes, openPresentation(bytes).snapshot()).scripts).toEqual(["cjk-jp"]);
});
