import { toTsv } from "@betteroffice/xlsx/headless";
import { boundedArchive, prepareOffice } from "./officeArchive";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";
import type { OfficeWorkerRequest, OfficeWorkerResult } from "./officePreviewProtocol";
import type { ParsedOdsWorkbook } from "./extendedDocumentPreview";
import { PreviewError, previewFailure } from "./previewFailure";

let workbook: ParsedOdsWorkbook["sheets"] = [];
function reply(result: OfficeWorkerResult) {
  self.postMessage(result, { transfer: "bytes" in result ? [result.bytes] : [] });
}
async function handle(input: OfficeWorkerRequest) {
  if (input.type === "sheet-page" || input.type === "sheet-copy") {
    const sheet = workbook[input.sheet];
    if (!sheet) throw new PreviewError({ code: "sheet-unavailable" });
    if (input.type === "sheet-copy") {
      const cells = sheet.rows.map((row, index) => {
        const signedColumns = sheet.signedNumberColumns[index];
        return row.map((input, column) => ({
          input,
          isFormula: signedColumns?.includes(column) ?? false,
        }));
      });
      reply({ type: "sheet-copy", sheet: input.sheet, text: toTsv(cells) });
      return;
    }
    reply({
      type: "sheet-page",
      sheet: input.sheet,
      index: input.index,
      rows: sheet.rows.slice(
        input.index * PREVIEW_PAGE_ROWS,
        (input.index + 1) * PREVIEW_PAGE_ROWS,
      ),
    });
    return;
  }
  if (input.kind === "docx" || input.kind === "xlsx" || input.kind === "pptx") {
    reply({ type: input.kind, ...(await prepareOffice(input.bytes, input.kind)) });
    return;
  }
  const { openDocument, openEpub, openNotebook, openRtf } =
    await import("./extendedDocumentPreview");
  if (input.kind === "ipynb" || input.kind === "rtf") {
    reply(input.kind === "ipynb" ? openNotebook(input.bytes) : openRtf(input.bytes));
    return;
  }
  const { archive } = await boundedArchive(input);
  const result =
    input.kind === "epub" ? await openEpub(archive) : await openDocument(archive, input.kind);
  if (result.type === "ods") {
    workbook = result.sheets;
    reply({
      ...result,
      sheets: result.sheets.map(({ signedNumberColumns: _signedNumberColumns, ...sheet }) => ({
        ...sheet,
        rows: sheet.rows.slice(0, PREVIEW_PAGE_ROWS),
      })),
    });
  } else reply(result);
}
self.addEventListener("message", (event: MessageEvent<OfficeWorkerRequest>) => {
  void handle(event.data).catch((cause: unknown) =>
    reply({ type: "error", ...previewFailure(cause, "parse-failed") }),
  );
});
