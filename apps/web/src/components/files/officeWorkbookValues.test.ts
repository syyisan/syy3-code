// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import { initWasm, openWorkbook } from "@betteroffice/xlsx";
import JSZip from "jszip";
import { beforeAll, describe, expect, it } from "vite-plus/test";

import { prepareOffice } from "./officeArchive";

// These read the values through the engine that draws the sheet, as it recalculates and formats what it is given.

const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const RELATIONSHIPS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const relationship = (id: string, type: string, target: string) =>
  `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"/>`;

beforeAll(async () => {
  await initWasm(
    await NodeFSP.readFile(
      new URL(
        "../../../node_modules/@betteroffice/xlsx/dist/generated/xlsx_wasm_bg.wasm",
        import.meta.url,
      ),
    ),
  );
});

async function openSheet(
  sheet: string,
  {
    styles,
    workbook = "",
    before = "",
  }: { styles?: string; workbook?: string; before?: string } = {},
) {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships ${RELATIONSHIPS}>${relationship("book", "officeDocument", "xl/workbook.xml")}</Relationships>`,
  );
  zip.file(
    "xl/workbook.xml",
    `<workbook ${MAIN} xmlns:r="${OFFICE}">${before}<sheets><sheet name="Sheet1" sheetId="1" r:id="sheet"/></sheets>${workbook}</workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<Relationships ${RELATIONSHIPS}>${relationship("sheet", "worksheet", "worksheets/sheet1.xml")}${styles === undefined ? "" : relationship("styles", "styles", "styles.xml")}</Relationships>`,
  );
  zip.file("xl/worksheets/sheet1.xml", `<worksheet ${MAIN}>${sheet}</worksheet>`);
  if (styles !== undefined) zip.file("xl/styles.xml", `<styleSheet ${MAIN}>${styles}</styleSheet>`);
  const { bytes, truncated } = await prepareOffice(
    await zip.generateAsync({ type: "arraybuffer", compression: "DEFLATE" }),
    "xlsx",
  );
  const opened = openWorkbook(new Uint8Array(bytes));
  const read = (a1: string) => {
    const [, letters, row] = /^([A-Z]+)(\d+)$/.exec(a1)!;
    let col = 0;
    for (const letter of letters!) col = col * 26 + letter.charCodeAt(0) - 64;
    const at = { row: Number(row) - 1, col: col - 1 };
    const result = opened.readCells({
      ranges: [
        { sheetId: opened.sheetInfo().sheetIds[0]!, range: { kind: "rowCol", start: at, end: at } },
      ],
    });
    if (!result.ok) throw new Error(`${a1} did not read`);
    return result.ranges[0]!.cells[0]![0]!;
  };
  return { truncated, show: (...cells: string[]) => cells.map((cell) => read(cell).displayText) };
}

const rows = (...lines: string[]) =>
  `<sheetData>${lines.map((line, index) => `<row r="${index + 1}">${line}</row>`).join("")}</sheetData>`;

describe("results a workbook saved", () => {
  it("shows a filtered sheet's saved subtotals, which the engine counts hidden rows into", async () => {
    const sheet = await openSheet(
      `<sheetData><row r="1"><c r="A1"><v>0</v></c><c r="B1"><f>SUBTOTAL(109,A2:A4)</f><v>6</v></c><c r="C1"><f>SUBTOTAL(3,A2:A4)</f><v>2</v></c><c r="D1"><f>B1+1</f></c></row><row r="2" hidden="1"><c r="A2"><v>1</v></c></row><row r="3"><c r="A3"><v>2</v></c></row><row r="4"><c r="A4"><v>4</v></c></row></sheetData><autoFilter ref="A1:A4"/>`,
    );
    expect(sheet.truncated).toBe(false);
    // D1 has no result of its own, so it is calculated, from the saved one.
    expect(sheet.show("B1", "C1", "D1")).toEqual(["6", "2", "7"]);
  });

  it("shows saved texts, booleans, errors and array results as they are", async () => {
    const sheet = await openSheet(
      rows(
        `<c r="A1" t="str"><f>"x"&amp;1</f><v>令和5年</v></c><c r="B1" t="b"><f>1=1</f><v>0</v></c><c r="C1" t="e"><f>1+1</f><v>#VALUE!</v></c><c r="D1" t="str"><f>"x"</f><v></v></c><c r="E1"><f t="array" ref="E1:E2">A1:A2</f><v>5</v></c>`,
        `<c r="E2"><v>6</v></c>`,
      ),
    );
    expect(sheet.show("A1", "B1", "C1", "D1", "E1", "E2")).toEqual([
      "令和5年",
      "FALSE",
      "#VALUE!",
      "",
      "5",
      "6",
    ]);
  });

  it("calculates formulas without a result, and all of them when the file asks for that", async () => {
    const formulas = rows(
      `<c r="A1"><v>2</v></c><c r="B1"><f>A1*2</f></c><c r="C1"><f>A1*3</f><v></v></c><c r="D1"><f>A1*4</f><v>0</v></c>`,
    );
    const saved = await openSheet(formulas, { workbook: '<calcPr calcId="191029"/>' });
    expect(saved.show("B1", "C1", "D1")).toEqual(["4", "6", "0"]);
    const recalculated = await openSheet(formulas, {
      workbook: '<calcPr calcId="124519" fullCalcOnLoad="1"/>',
    });
    expect(recalculated.show("B1", "C1", "D1")).toEqual(["4", "6", "8"]);
  });

  it("calculates a workbook Apache POI saved without evaluating it", async () => {
    const sheet = await openSheet(
      rows(
        `<c r="A1" t="n"><v>120.0</v></c><c r="B1" t="n"><f>A1*2</f><v>0.0</v></c><c r="C1" t="str"><f>"x"&amp;A1</f><v></v></c><c r="D1" t="b"><f>A1=120</f><v>0</v></c>`,
      ),
    );
    expect(sheet.show("B1", "C1", "D1")).toEqual(["240", "x120", "TRUE"]);
  });

  it("shows the results LibreOffice saved, zeros included", async () => {
    // It names no calculation engine either, but one result that is not 0 tells that it calculated.
    const sheet = await openSheet(
      rows(
        `<c r="A1"><v>120</v></c><c r="B1"><f aca="false">A1*2</f><v>0</v></c><c r="C1"><f aca="false">A1*3</f><v>361</v></c>`,
      ),
      {
        workbook: '<calcPr iterateCount="100" refMode="A1" iterate="false" iterateDelta="0.0001"/>',
      },
    );
    expect(sheet.show("B1", "C1")).toEqual(["0", "361"]);
  });

  it("calculates a shared formula's cell without a result when the first cell has one", async () => {
    const sheet = await openSheet(
      rows(
        `<c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B3" si="0">A1*10</f><v>10</v></c>`,
        `<c r="A2"><v>2</v></c><c r="B2"><f t="shared" si="0"/></c>`,
        `<c r="A3"><v>3</v></c><c r="B3"><f t="shared" si="0"/><v>31</v></c>`,
      ),
    );
    expect(sheet.show("B1", "B2", "B3")).toEqual(["10", "20", "31"]);
  });

  it("finds a shared formula's text after a cell that has its result", async () => {
    const sheet = await openSheet(
      rows(
        `<c r="A1"><v>1</v></c><c r="B1"><f t="shared" si="0"/><v>11</v></c>`,
        `<c r="A2"><v>2</v></c><c r="B2"><f t="shared" ref="B1:B3" si="0">A2*10</f><v>20</v></c>`,
        `<c r="A3"><v>3</v></c><c r="B3"><f t="shared" si="0"/></c>`,
      ),
    );
    expect(sheet.show("B1", "B2", "B3")).toEqual(["11", "20", "30"]);
  });
});

describe("a workbook with more text than the preview keeps", () => {
  it("keeps every number whole, and the totals with them", async () => {
    const text = "あ".repeat(4_000);
    const long = Array.from(
      { length: 264 },
      (_, index) => `<c r="A${index + 2}" t="inlineStr"><is><t>${text}</t></is></c>`,
    );
    const sheet = await openSheet(
      rows(
        '<c r="A1"><f>SUM(B2:B265)</f></c><c r="B1"><f>SUM(B2:B265)</f><v>324678921</v></c>',
        ...long.map(
          (cell, index) =>
            `${cell}<c r="B${index + 2}"><v>1234567</v></c><c r="C${index + 2}" t="b"><v>1</v></c><c r="D${index + 2}" t="e"><v>#DIV/0!</v></c>`,
        ),
      ),
    );
    expect(sheet.truncated).toBe(true);
    expect(sheet.show("A265", "B265", "C265", "D265")).toEqual(["", "1234567", "TRUE", "#DIV/0!"]);
    expect(sheet.show("A1", "B1")).toEqual(["325925688", "324678921"]);
  });

  it("does not cut a sheet of numbers alone", async () => {
    const sheet = await openSheet(
      `<sheetData>${Array.from({ length: 60_000 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><v>${1_000_000_000 + index}</v></c><c r="B${index + 1}"><v>1234567890</v></c></row>`).join("")}</sheetData>`,
    );
    expect(sheet.truncated).toBe(false);
    expect(sheet.show("A60000", "B60000")).toEqual(["1000059999", "1234567890"]);
  });
});

describe("Japanese dates", () => {
  const styleSheet = (formats: readonly string[], fonts = "") =>
    `<numFmts count="${formats.length}">${formats
      .map(
        (code, index) =>
          `<numFmt numFmtId="${176 + index}" formatCode="${code.replaceAll('"', "&quot;")}"/>`,
      )
      .join("")}</numFmts>${fonts}<cellXfs count="${formats.length + 1}"><xf numFmtId="0"/>${formats
      .map(
        (_, index) =>
          `<xf numFmtId="${176 + index}" applyNumberFormat="1"><alignment horizontal="left"/></xf>`,
      )
      .join("")}</cellXfs>`;
  const formatted = async (
    cells: readonly (readonly [string, number, string?])[],
    workbook = "",
  ) => {
    const sheet = await openSheet(
      rows(
        ...cells.map(
          ([, value], index) => `<c r="A${index + 1}" s="${index + 1}"><v>${value}</v></c>`,
        ),
      ),
      { styles: styleSheet(cells.map(([code]) => code)), before: workbook },
    );
    return sheet.show(...cells.map((_, index) => `A${index + 1}`));
  };

  it("shows eras and weekdays", async () => {
    const long = '[$-411]ggge"年"m"月"d"日"';
    const cases: [string, number, string][] = [
      ['ggge"年"m"月"d"日"', 45000, "令和5年3月15日"],
      ["[$-411]ge.m.d", 45000, "R5.3.15"],
      ["[$-411]GEE.MM.DD;@", 45000, "R05.03.15"],
      ['[$-411]gge"年"', 45000, "令5年"],
      ['[$-ja-JP-x-gannen]ggge"年"m"月"d"日";@', 43586, "令和元年5月1日"],
      [long, 43586, "令和1年5月1日"],
      [long, 43585, "平成31年4月30日"],
      [long, 32516, "平成1年1月8日"],
      [long, 32515, "昭和64年1月7日"],
      [long, 9856, "昭和1年12月25日"],
      [long, 9855, "大正15年12月24日"],
      [long, 4595, "大正1年7月30日"],
      [long, 4594, "明治45年7月29日"],
      ["yyyy/m/d(aaa)", 45000, "2023/3/15(水)"],
      ['m"月"d"日" aaaa', 45003.75, "3月18日 土曜日"],
      ['[$-411]ggge"年"m"月"d"日" h:mm', 45000.5, "令和5年3月15日 12:00"],
      // Not Japanese, or not known to be: a Western year rather than a wrong one.
      ["e/m/d", 45000, "2023/3/15"],
      ["[$-404]e/m/d", 45000, "2023/3/15"],
      ["[$-804]yyyy/m/d aaaa", 45000, "2023/3/15 Wednesday"],
      // Neither letters in a number format nor a value outside the calendar make a date.
      ["0.00E+00", 45000, "4.50E+04"],
      ['0"g"', 5, "5g"],
    ];
    expect(await formatted(cases)).toEqual(cases.map(([, , shown]) => shown));
  });

  it("reads the days of a workbook that counts from 1904", async () => {
    expect(
      await formatted([['ggge"年"m"月"d"日"(aaa)', 45000 - 1462]], '<workbookPr date1904="1"/>'),
    ).toEqual(["令和5年3月15日(水)"]);
  });

  it("shows a saved result in full, and a date the engine calculates in the Western calendar", async () => {
    const sheet = await openSheet(
      rows(
        `<c r="A1" s="1"><v>45000</v></c><c r="B1" s="1"><f>A1+1</f><v>45001</v></c><c r="C1" s="1"><f>A1+2</f></c><c r="D1"><f>A1+3</f></c>`,
      ),
      { styles: styleSheet(['ggge"年"m"月"d"日"']) },
    );
    // D1 adds to A1, which is still a number.
    expect(sheet.show("A1", "B1", "C1", "D1")).toEqual([
      "令和5年3月15日",
      "令和5年3月16日",
      "2023年3月17日",
      "45003",
    ]);
  });

  const builtIn = async (fonts: string) => {
    const ids = [27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58];
    const sheet = await openSheet(
      rows(...ids.map((_, index) => `<c r="A${index + 1}" s="${index}"><v>45000.5</v></c>`)),
      {
        styles: `${fonts}<cellXfs>${ids.map((id) => `<xf numFmtId="${id}"/>`).join("")}</cellXfs>`,
      },
    );
    return sheet.show(...ids.map((_, index) => `A${index + 1}`));
  };

  it("knows the formats a Japanese Excel leaves undefined", async () => {
    const short = "R5.3.15";
    const long = "令和5年3月15日";
    const expected = [
      [short, long, long, "3/15/23", "2023年3月15日", "12時00分", "12時00分00秒"],
      ["2023年3月", "3月15日", short, short, long, "2023年3月", "3月15日", long],
      ["2023年3月", "3月15日", short, long],
    ].flat();
    expect(await builtIn("")).toEqual(expected);
    expect(await builtIn('<fonts><font><charset val="128"/></font></fonts>')).toEqual(expected);
  });

  it("does not read a Chinese workbook's undefined formats as Japanese", async () => {
    expect((await builtIn('<fonts><font><charset val="134"/></font></fonts>')).join()).not.toMatch(
      /R5|令和/,
    );
  });
});
