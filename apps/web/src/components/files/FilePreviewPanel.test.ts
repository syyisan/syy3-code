// @effect-diagnostics nodeBuiltinImport:off - reads a binary test fixture and encrypts test files.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import JSZip from "jszip";
import { openRtf, openNotebook, openDocument } from "./extendedDocumentPreview";
import { unlockOpenDocument } from "./openDocumentEncryption";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ProjectReadFileError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { isBrowserPreviewFile } from "~/browser/openFileInPreview";
import { isPdfPreviewFile } from "./BrowserDocumentFrame";
import { buildFileReviewComment } from "~/reviewCommentContext";
import {
  promptFileCommentEntries,
  remapFileCommentAnnotations,
  restoreFileCommentAnnotations,
} from "./fileCommentAnnotations";
import { resolveEditorSelectedLineRange } from "./FileSelectionToolbar";
import {
  filePreviewReadErrorMessage,
  isMarkdownPreviewFile,
  resolveFilePreviewPath,
  shouldShowFileExplorer,
  workspaceAssetResource,
} from "./filePreviewMode";

const decodeReadError = Schema.decodeSync(ProjectReadFileError);

describe("file preview read errors", () => {
  // regression: #15628 read errors from servers without attempted paths keep their own message
  it("preserves the public message from older servers", () => {
    const error = decodeReadError({
      _tag: "ProjectReadFileError",
      message: "Legacy file read failure.",
    });
    expect(filePreviewReadErrorMessage(error)).toBe("Legacy file read failure.");
  });
});

describe("file comment annotations", () => {
  it("restores this file's comments under their last line, without quotes", () => {
    const comment = (id: string, filePath: string, startLine: number, text: string) =>
      buildFileReviewComment({ id, filePath, startLine, endLine: 3, text, contents: "a\nb\nc\n" });

    expect(
      restoreFileCommentAnnotations(
        [
          comment("range", "a.ts", 1, "First"),
          comment("quote", "a.ts", 3, ""),
          comment("other-file", "b.ts", 3, "Elsewhere"),
          { ...comment("diff", "a.ts", 3, "In a diff"), sectionId: "turn:1" },
          comment("single", "a.ts", 3, "Second"),
          { ...comment("changed", "a.ts", 3, "Code changed"), diff: "old" },
        ],
        "a.ts",
        "a\nb\nc\n",
      ),
    ).toEqual([
      {
        lineNumber: 3,
        metadata: {
          entries: [
            {
              id: "range",
              kind: "comment",
              startLine: 1,
              endLine: 3,
              text: "First",
            },
            {
              id: "single",
              kind: "comment",
              startLine: 3,
              endLine: 3,
              text: "Second",
            },
          ],
        },
      },
    ]);
  });

  it("restores a comment whose quote was cut while its lines still start with the quoted code", () => {
    const contents = ["a", "b", "c"].map((letter) => letter.repeat(15_000)).join("\n");
    const comment = buildFileReviewComment({
      id: "cut",
      filePath: "a.ts",
      startLine: 1,
      endLine: 3,
      text: "Too long",
      contents,
    });
    expect(comment.endIndex).toBe(1);
    expect(restoreFileCommentAnnotations([comment], "a.ts", contents)).toHaveLength(1);
    expect(restoreFileCommentAnnotations([comment], "a.ts", `x${contents}`)).toHaveLength(0);
  });

  it("keeps an annotation range attached when Pierre remaps its anchor line", () => {
    expect(
      remapFileCommentAnnotations([
        {
          lineNumber: 20,
          metadata: {
            entries: [
              {
                id: "comment-1",
                kind: "comment",
                startLine: 7,
                endLine: 16,
                text: "Keep this guarded.",
              },
            ],
          },
        },
      ]),
    ).toEqual([
      {
        lineNumber: 20,
        metadata: {
          entries: [
            {
              id: "comment-1",
              kind: "comment",
              startLine: 11,
              endLine: 20,
              text: "Keep this guarded.",
            },
          ],
        },
      },
    ]);
  });

  it("shows only drafts and comments still in the prompt", () => {
    const entry = (id: string, kind: "draft" | "comment") => ({
      id,
      kind,
      startLine: 3,
      endLine: 3,
      text: "",
    });
    expect(
      promptFileCommentEntries(
        [entry("sent", "comment"), entry("new", "draft"), entry("kept", "comment")],
        new Set(["kept"]),
      ),
    ).toEqual([entry("new", "draft"), entry("kept", "comment")]);
  });
});

describe("isMarkdownPreviewFile", () => {
  it("recognizes markdown and MDX files case-insensitively", () => {
    expect(isMarkdownPreviewFile("README.md")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.MDX")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.MARKDOWN")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.mdown")).toBe(true);
    expect(isMarkdownPreviewFile("docs/guide.mkd")).toBe(true);
  });
});

describe("browser document file detection", () => {
  it("treats hash and question marks in workspace paths as filename characters", () => {
    expect(isPdfPreviewFile("spec.pdf#notes.txt")).toBe(false);
    expect(isPdfPreviewFile("Q#4/report.pdf")).toBe(true);
    expect(isPdfPreviewFile("why?.pdf")).toBe(true);
    expect(isBrowserPreviewFile("page.html#notes.txt")).toBe(false);
    expect(isBrowserPreviewFile("Q#4/index.html")).toBe(true);
  });
});

describe("resolveFilePreviewPath", () => {
  it.each([
    ["/repo/project", null],
    ["/repo/project/", null],
    [".", null],
    [null, null],
    ["/repo/project/src", "/repo/project/src"],
    ["/repo/project/src/main.ts", "/repo/project/src/main.ts"],
    ["src/main.ts", "src/main.ts"],
    ["/repo/project-other", "/repo/project-other"],
  ])("opens %s in the appropriate workspace surface", (path, expected) => {
    const relativePath = resolveFilePreviewPath(path, "/repo/project");
    expect(relativePath).toBe(expected);
    if (expected === null) {
      expect(
        shouldShowFileExplorer({ relativePath, explorerOpen: false, attachmentOpen: false }),
      ).toBe(true);
    }
  });
});

describe("workspaceAssetResource", () => {
  const input = {
    kind: "workspace-file" as const,
    threadRef: {
      environmentId: "env" as ScopedThreadRef["environmentId"],
      threadId: "thread-1" as ScopedThreadRef["threadId"],
    },
    workspaceRoot: "/repo",
    absolutePath: "/repo/docs/index.html",
  };

  // regression: #21067 images outside the workspace load through the host media resource
  it("serves a file outside the workspace as host media and keeps workspace files on workspace access", () => {
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: false }),
    ).toEqual({ _tag: "media-file", threadId: "thread-1", path: "/tmp/screenshots/shot.png" });
    expect(workspaceAssetResource({ ...input, draft: false })).toEqual({
      _tag: "workspace-file",
      threadId: "thread-1",
      path: "/repo/docs/index.html",
    });
  });

  it("names the workspace root for a draft, which the server cannot resolve from a thread", () => {
    expect(workspaceAssetResource({ ...input, draft: true })).toEqual({
      _tag: "draft-workspace-file",
      cwd: "/repo",
      path: "/repo/docs/index.html",
    });
    expect(
      workspaceAssetResource({ ...input, absolutePath: "/tmp/screenshots/shot.png", draft: true }),
    ).toEqual({ _tag: "draft-workspace-file", cwd: "/repo", path: "/tmp/screenshots/shot.png" });
  });
});

describe("document preview contents", () => {
  const bytes = (text: string) => new TextEncoder().encode(text).buffer;

  it.each([
    ["control symbols", String.raw`{\rtf1 Jean\_Luc\-X\~Y}`, "Jean\u2011Luc\u00adX\u00a0Y"],
    [
      "named spaces, joiners and direction marks",
      String.raw`{\rtf1 A\tab B\emspace C\enspace D\qmspace E\zwj F\zwnj G\zwbo H\ltrmark I\rtlmark J}`,
      "A\tB\u2003C\u2002D\u2005E\u200dF\u200cG\u200bH\u200eI\u200fJ",
    ],
    ["a Unicode fallback", String.raw`{\rtf1 Jean\u8209\_Luc}`, "Jean\u2011Luc"],
    [
      "visible text around hidden character formatting",
      String.raw`{\rtf1 A{\v hidden{\v0 B}hidden}C\v hidden\v0 D\v hidden\plain E}`,
      "ABCDE",
    ],
    ["a tracked replacement", String.raw`{\rtf1 aaa{\deleted bbb}{\revised BBB}ccc}`, "aaaBBBccc"],
    [
      "text after a deletion reset",
      String.raw`{\rtf1 A\deleted old\deleted0 B\deleted old\plain C}`,
      "ABC",
    ],
    [
      "text around a deleted Unicode span",
      String.raw`{\rtf1 A{\deleted\uc1\u945\deleted0 old}B}`,
      "AB",
    ],
    ["a Unicode alternative", String.raw`{\rtf1\ansi {\upr{caf?}{\*\ud caf\u233?}}}`, "café"],
    [
      "a Unicode alternative without its hidden destinations",
      String.raw`{\rtf1\ansi A{\upr{?}{\*\ud{\u945?}}}{\*\ud B}{\*\unknown{\upr{C}{\*\ud D}}}E}`,
      "AαE",
    ],
    [
      "an ANSI alternative without a Unicode alternative",
      String.raw`{\rtf1\ansi Price: {\upr{fallback}{\*\unknown alternate}} confirmed.{\upr{ once}}}`,
      "Price: fallback confirmed. once",
    ],
    [
      "an ANSI alternative whose binary data resembles a Unicode alternative",
      String.raw`{\rtf1\ansi Price: {\upr{fallback{\*\pict\bin10 }}{\*\ud x}}} confirmed.}`,
      "Price: fallback confirmed.",
    ],
    [
      "a Unicode alternative after deeply nested ANSI groups and binary data",
      String.raw`{\rtf1\ansi {\upr{\{{{{caf}}}{\*\pict\bin3 }}{}?\}}{\*\ud {{{caf}}}\u233?}}}`,
      "café",
    ],
    [
      "nested table cells",
      String.raw`{\rtf1\ansi\trowd\cellx3000\pard\intbl\itap2 Inner A\nestcell\pard\intbl\itap2 Inner B\nestcell{\*\nesttableprops\trowd\cellx1500\cellx3000\nestrow}\pard\intbl\itap1\cell\row}`,
      "Inner A\tInner B\t",
    ],
    [
      "a Unicode fallback longer than ten bytes",
      String.raw`{\rtf1\ansi\uc11\u945abcdefghijkZ}`,
      "αZ",
    ],
  ])("keeps the text of %s", (_name, source, expected) => {
    const result = openRtf(bytes(source));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html.replaceAll(/<[^>]*>/g, "")).toBe(expected);
  });

  it.each(["?", String.raw`\'3f`, String.raw`\\`])(
    "consumes skipped rich text Unicode fallback %s",
    (fallback) => {
      const result = openRtf(bytes(String.raw`{\rtf1{\*\unknown\u945` + fallback + "}Hello}"));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>Hello</p>");
    },
  );

  it("limits nesting through chained RTF Unicode alternatives", () => {
    const chain = String.raw`\upr{}{\*\ud `.repeat(200);
    expect(() => openRtf(bytes(String.raw`{\rtf1 ${chain}${"}".repeat(200)}}`))).toThrow(
      expect.objectContaining({ code: "rtf-too-deep" }),
    );
  });

  it.each([
    ["paragraphs", String.raw`\pard\intbl Apples\par\pard\intbl green\cell`],
    // TextEdit ends a paragraph with a backslash before the line break.
    ["TextEdit paragraphs", "\\pard\\intbl\\itap1 Apples\\\ngreen\\cell "],
    ["line breaks", String.raw`\pard\intbl Apples\line green\cell`],
    ["TextEdit line breaks", String.raw`\pard\intbl Apples\uc0\u8232 green\cell`],
  ])("keeps the %s of a rich text table cell in its row", (_kind, cell) => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\trowd\cellx1000\cellx2000` +
          cell +
          String.raw`\pard\intbl 3\cell\row\pard After\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>Apples green\t3\t<br>After<br></p>");
  });

  it("keeps successive rows of a nested RTF table on separate lines", () => {
    const source = String.raw`{\rtf1\ansi
\pard Before table\par
\trowd\cellx3000
\pard\intbl\itap2 Item\nestcell\pard\intbl\itap2 Quantity\nestcell
{\*\nesttableprops\trowd\cellx1500\cellx3000\nestrow}{\nonesttables\par}
\pard\intbl\itap2 Bolts\nestcell\pard\intbl\itap2 Four\nestcell
{\*\nesttableprops\trowd\cellx1500\cellx3000\nestrow}{\nonesttables\par}
\pard\intbl\itap1\cell\row
\pard After table\par
}`;
    const result = openRtf(bytes(source));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Before table<br>Item\tQuantity\t<br>Bolts\tFour\t<br>After table<br></p>",
    );
  });

  it.each([
    ["a child destination", String.raw`A{\*\nesttableprops{\*\vendor\nestrow}\nestrow}B`, "A<br>B"],
    [
      "a compatibility paragraph",
      String.raw`{\intbl\itap2 A\nestcell}{\*\nesttableprops\nestrow}{\nonesttables\par}{\intbl\itap2 B\nestcell}{\*\nesttableprops\nestrow}`,
      "A\t<br>B\t<br>",
    ],
    [
      "an ungrouped row marker",
      String.raw`\intbl A\nestcell\nestrow B\nestcell\nestrow`,
      "A\t<br>B\t<br>",
    ],
  ])("keeps nested row boundaries with %s", (_name, source, expected) => {
    const result = openRtf(bytes(String.raw`{\rtf1\ansi ` + source + "}"));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${expected}</p>`);
  });

  it("breaks the line at Unicode paragraph separators in RTF text", () => {
    const result = openRtf(bytes(String.raw`{\rtf1\uc0 A\u8232 B\u8233 C}`));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>A<br>B<br>C</p>");
  });

  it("puts RTF line breaks in the cell or paragraph they end up in, also around text boxes", () => {
    // \pard and \intbl can follow the lines they format, even past a hidden footnote.
    const lateTableProperties = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\cellx2000\pard A\'0aB\line C{\v\footnote hidden}\intbl\par D\u10?E\cell\row F\'0a{\b G}\line H\pard\par}`,
      ),
    );
    if (lateTableProperties.type !== "document") throw new Error("Expected document");
    expect(lateTableProperties.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B C D E\t<br>F\n<strong>G</strong><br>H<br></p>",
    );
    // A nested group's own table state stays out of the lines around it, and a text box keeps its own.
    const nestedTableState = openRtf(
      bytes(
        String.raw`{\rtf1\trowd\pard\intbl A\line B{\pard}\cell\row\pard {\shp{\*\shpinst{\shptxt\pard C\line D}}}{\intbl E\cell\row}\par}`,
      ),
    );
    if (nestedTableState.type !== "document") throw new Error("Expected document");
    expect(nestedTableState.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A B\t<br>C<br>DE\t<br><br></p>",
    );
    const textBoxParagraph = openRtf(
      bytes(String.raw`{\rtf1 A\line B{\shptxt inner\par}\intbl\cell\row}`),
    );
    if (textBoxParagraph.type !== "document") throw new Error("Expected document");
    expect(textBoxParagraph.pages[0]!.html).toBe("<p data-rtf-whitespace>A Binner<br>\t<br></p>");
    const boxPage = openRtf(
      bytes(String.raw`{\rtf1 A\line B{\shptxt C\page D\line E}F\line G\intbl\cell\row}`),
    );
    if (boxPage.type !== "document") throw new Error("Expected document");
    expect(boxPage.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>A<br>BC</p>",
      "<p data-rtf-whitespace>D<br>EF G\t<br></p>",
    ]);
    const unfinishedParagraph = openRtf(bytes(String.raw`{\rtf1 First\page Last\line}`));
    if (unfinishedParagraph.type !== "document") throw new Error("Expected document");
    expect(unfinishedParagraph.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>First</p>",
      "<p data-rtf-whitespace>Last<br></p>",
    ]);
    // Word starts each paragraph of a text box with \pard, even in a table cell.
    const cellTextBox = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\trowd\cellx2000\cellx4000\pard\intbl Pears {\shp{\*\shpinst{\sp{\sn shapeType}{\sv 202}}{\shptxt\pard\plain Box one.\par \pard\plain Box two.}}}\cell 5\cell\row}`,
      ),
    );
    if (cellTextBox.type !== "document") throw new Error("Expected document");
    expect(cellTextBox.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Pears Box one. Box two.\t5\t<br></p>",
    );
  });

  it("shows LibreOffice's Symbol and Wingdings list bullets, however the marker names its font", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff4{\fonttbl{\f4 Calibri;}{\f6 Wingdings;}{\f8 Symbol;}}{\listtext\pard\plain \rtlch\af8 \ltrch\dbch\af8 \u61623\'3f\tab}one\par{\listtext\pard\plain  \u61607\'3f\tab}two\par{\listtext\pard\plain \f6 \u-3929\'3f\tab}three\par body \u61623\'3f}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br> \u25aa\ttwo<br>\u25aa\tthree<br>body \uf0b7</p>",
    );
  });

  it("shows Word's own Symbol and Wingdings list bullets, written as symbol font bytes", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}{\f10\fnil\fcharset2 Wingdings;}{\f11\fcharset0 Courier New;}}{\listtext\pard\plain \f3\loch\af3\hich\f3 \'b7\tab}one\par{\listtext\pard\plain \f11 o\tab}two\par{\listtext\pard\plain \f10\loch\af10\hich\f10 \'a7\tab}three\par body {\f3 \'b7}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br>o\ttwo<br>\u25aa\tthree<br>body \u00b7</p>",
    );
  });

  it("keeps unescaped high bytes in RTF list markers and text", () => {
    const source = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}{\f3\fcharset2 Symbol;}}{\listtext\f3 ${"\xb7"}\tab}one\par{\listtext\f0 ${"\x95"}\tab}two ${"\x80\xe9"}}`;
    const result = openRtf(Uint8Array.from(source, (char) => char.charCodeAt(0)).buffer);
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>\u2022\tone<br>\u2022\ttwo \u20ac\u00e9</p>",
    );
  });

  it("shows characters LibreOffice saved in the Symbol font as the symbols, not private-use boxes", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\froman\fprq2\fcharset0 Times New Roman;}{\f1\froman\fprq2\fcharset2{\*\panose 05050102010706020507}Symbol;}{\f6\fnil\fprq2\fcharset2 Wingdings;}}Angle {\rtlch\af7\ltrch\hich\af1\dbch\af7\loch\f1 \u-3999\'3f} = 5{\loch\f1 \u-3919\'b1}2 {\f1 \u-3968\'3f} {\f6 \u-3999\'3f}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Angle \u03b1 = 5\u00b12 \uf080 \uf061</p>",
    );
  });

  it("shows WordPad's Symbol list bullets, written in its older pntext markers", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0\fswiss\fcharset0 Arial;}{\f1\fnil\fcharset2 Symbol;}}\pard{\pntext\f1\'B7\tab}{\*\pn\pnlvlblt\pnf1\pnindent0{\pntxtb\'B7}}\fi-720\li720 one\par{\pntext\f0 1.\tab}two\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>\u2022\tone<br>1.\ttwo<br></p>");
  });

  it("shows the text of LibreOffice placeholder fields saved as MACROBUTTON", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi Name: {\field{\*\fldinst MACROBUTTON  None ${"\r\n"} fill me}} {\field{\*\fldinst MACROBUTTON  None caf\u233\'e9 \u1048\'3f\u1084\'3f\u1103\'3f \u21517\'3f\u21069\'3f a \{b\} c\\d}} {\v{\field{\*\fldinst MACROBUTTON  None secret}}}{\field{\*\fldinst MACROBUTTON NoMacro [old]}{\fldrslt [shown]}}{\field{\*\fldinst MACROBUTTON NoMacro}{\fldrslt  once}}\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>Name: fill me caf\u00e9 \u0418\u043c\u044f \u540d\u524d a {b} c\\d [shown] once<br></p>",
    );
  });

  it("underlines RTF text with every underline style", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\ul single} {\uldb double\uldb0  plain} {\ulw words} {\uld dotted} {\ulwave wave} {\ulc1 color}}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><u>single</u> <u>double</u> plain <u>words</u> <u>dotted</u> <u>wave</u> color</p>",
    );
  });

  it("reports the aggregate OpenDocument decryption limit for supported encryption", async () => {
    const parts = Array.from(
      { length: 21 },
      (_, index) => `<m:file-entry m:full-path="part-${index}.xml" m:size="1">
        <m:encryption-data m:checksum-type="SHA1/1K" m:checksum="AA==">
          <m:algorithm m:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" m:initialisation-vector="AA=="/>
          <m:key-derivation m:key-derivation-name="PBKDF2" m:iteration-count="1000000" m:salt="AA=="/>
        </m:encryption-data>
      </m:file-entry>`,
    );
    const archive = new JSZip().file(
      "META-INF/manifest.xml",
      `<m:manifest xmlns:m="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">${parts.join("")}</m:manifest>`,
    );
    using derive = vi.spyOn(crypto.subtle, "deriveBits");
    await expect(unlockOpenDocument(archive, "open me")).rejects.toMatchObject({
      code: "office-decryption-limit",
    });
    expect(derive).not.toHaveBeenCalled();
  });

  it("decodes rich text formatting and Unicode without showing hidden destinations", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi{\fonttbl{\f0 Hidden font;}}Hello \b bold\b0\par Unicode: \u945?{\*\unknown hidden\_\emspace\zwj}{\field{\*\fldinst HYPERLINK "https://example.com"}{\fldrslt visible}}}`,
      ),
    );
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    const html = result.pages[0]!.html;
    expect(html.replaceAll(/<[^>]*>/g, "")).toBe("Hello boldUnicode: αvisible");
    expect(html).toContain("<strong>");
    expect(html).not.toContain("https:");
    const styled = openRtf(
      bytes(
        "{\\rtf1\\ansi\\b \\uc0\\u55357 \\u56960  Launch\\b0  \\i\\uc1\\u-10187?\\u-8904?\\i0}",
      ),
    );
    if (styled.type !== "document") throw new Error("Expected document");
    expect(styled.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><strong>🚀 Launch</strong> <em>𝔸</em></p>",
    );
    const fallbacks = openRtf(bytes("{\\rtf1\\b\\uc1\\u-10179\\_\\uc0\\u-8576 }"));
    if (fallbacks.type !== "document") throw new Error("Expected document");
    expect(fallbacks.pages[0]!.html).toBe("<p data-rtf-whitespace><strong>🚀</strong></p>");
    const escapedBreak = openRtf(bytes("{\\rtf1\\b A\\u66\\\nC\\par D}"));
    if (escapedBreak.type !== "document") throw new Error("Expected document");
    expect(escapedBreak.pages[0]!.html).toBe(
      "<p data-rtf-whitespace><strong>ABC</strong><br><strong>D</strong></p>",
    );
  });

  it("breaks lines at the paragraph and line breaks TextEdit writes", () => {
    const html = (rtf: string) => {
      const result = openRtf(bytes(rtf));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages.map((page) => page.html);
    };
    const textEdit = String.raw`{\rtf1\ansi{\fonttbl\f0\fswiss Helvetica;}
\pard\f0\fs24 \cf0 First\
Second\
\
Third}`;
    const expected = html(
      String.raw`{\rtf1\ansi{\fonttbl\f0\fswiss Helvetica;}\pard\f0\fs24 \cf0 First\par Second\par \par Third}`,
    );
    expect(html(textEdit)).toEqual(expected);
    expect(html(textEdit.replaceAll("\n", "\r\n"))).toEqual(expected);
    const lineBreak = html(String.raw`{\rtf1\ansi First line\line Second line}`);
    expect(lineBreak).toEqual(["<p data-rtf-whitespace>First line<br>Second line</p>"]);
    expect(html(String.raw`{\rtf1\ansi{\v\line\line\line}First line\line Second line}`)).toEqual(
      lineBreak,
    );
    expect(html(String.raw`{\rtf1\ansi First line\uc0\u8232 Second line}`)).toEqual(lineBreak);
    expect(html(String.raw`{\rtf1\ansi First line\u8232?Second line{\deleted\u8232?}}`)).toEqual(
      lineBreak,
    );
  });

  it("shows ruby text saved as an RTF EQ field with an empty result", () => {
    const eq = (code: string, result = "{}") =>
      String.raw`{\field{\*\fldinst { EQ ${code}}}{\fldrslt ${result}}}`;
    const ruby = String.raw`\\* jc2 \\* "Font:Arial" \\* hps12 \\o\\ad(\\s\\up 10(\u12363\'3f\u12435\'3f),\u28450\'3f)`;
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Arial;}{\f1\fcharset128 MS Mincho;}}A${eq(ruby)}B ` +
          // Centred ruby has no \a switch, and other runs can split the field code.
          String.raw`{\b ${eq(String.raw`\\* jc0 \\o(\\s\\up 11(}{\f1\fs12 \'82\'a9}{),}{\f1\b R&D}{)`)}} ` +
          // A result is not doubled, and hidden ruby and other equations stay out.
          String.raw`${eq(ruby, "shown")}{\v ${eq(ruby)}}${eq(String.raw`\\f(1,2)`)} ` +
          // A code with a break in it is left out and the text around it stays.
          String.raw`${eq(ruby.replace("),", String.raw`),\par `))}end` +
          // Many formatting words stay quick to read.
          eq(String.raw`\cs1\langfe1\insrsid1 `.repeat(60) + ruby, "shown") +
          "}",
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>A<ruby>漢<rt>かん</rt></ruby>B " +
        "<strong><ruby>R&amp;D<rt>か</rt></ruby></strong> shown endshown</p>",
    );
  });

  it.each([
    ["LibreOffice", ""],
    // Word adds a drawing that repeats the box for older readers.
    [
      "Word",
      String.raw`{\shprslt{\*\do\dobxcolumn{\dptxbx{\dptxbxtext\pard Trucks leave at noon\par}}}}`,
    ],
    ["a plain fallback", String.raw`{\shprslt\pard Trucks leave at noon\par}`],
  ])("shows the text of a %s rich text box once, without shape properties", (_writer, result) => {
    for (const gap of ["", "\r\n".repeat(40)]) {
      const html = openRtf(
        bytes(
          String.raw`{\rtf1\ansi Before\par{\shp{\*${gap}\shpinst\shpleft0{\sp{\sn shapeType}{\sv 202}}{\shptxt\pard Trucks leave at noon\par}}` +
            result +
            String.raw`}After\par}`,
        ),
      );
      if (html.type !== "document") throw new Error("Expected document");
      expect(html.pages[0]!.html).toBe(
        "<p data-rtf-whitespace>Before<br>Trucks leave at noon<br>After<br></p>",
      );
    }
  });

  it("preserves rich text page breaks and formatting without splitting hidden destinations", () => {
    const result = openRtf(
      bytes(String.raw`{\rtf1\b First\page Second\b0{\*\unknown \page hidden}\page Third\page}`),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.navigation).toBe("page");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace><strong>First</strong></p>",
      "<p data-rtf-whitespace><strong>Second</strong></p>",
      "<p data-rtf-whitespace>Third</p>",
    ]);
    expect(() => openRtf(bytes(String.raw`{\rtf1 ` + String.raw`\page`.repeat(501) + "}"))).toThrow(
      expect.objectContaining({ code: "rtf-too-many-pages" }),
    );
  });

  it("starts a new line at rich text section and column breaks", () => {
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\sectd\cols2\pard North quota: 120\column South quota: 240\page East quota: 360\sect\sectd\pard West quota: 480\par}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>North quota: 120<br>South quota: 240</p>",
      "<p data-rtf-whitespace>East quota: 360<br>West quota: 480<br></p>",
    ]);
    const written = openRtf(
      bytes(String.raw`{\rtf1\ansi First\par\sect\sectd Second\par\column Third\page\sect Fourth}`),
    );
    if (written.type !== "document") throw new Error("Expected document");
    expect(written.pages.map((page) => page.html)).toEqual([
      "<p data-rtf-whitespace>First<br>Second<br>Third</p>",
      "<p data-rtf-whitespace>Fourth</p>",
    ]);
  });

  it.each([
    ["text after a break", String.raw`A\par B\sect C`, "A<br>B<br>C"],
    ["a held line", String.raw`A\line\sect B\line C\column D`, "A<br>B<br>C<br>D"],
    ["a line held in a table", String.raw`\intbl A\line\sect B`, "A <br>B"],
    ["an encoded line break", String.raw`A\'0a\sect B`, "A\n<br>B"],
    [
      "a text box",
      String.raw`A\line{\shptxt\sect B\sect\sect C\line}\column D`,
      "A<br>B<br>C<br>D",
    ],
    ["a nested row", String.raw`A\nestrow\cell\row\sect B`, "A<br>B"],
    [
      "an equation that is left out",
      String.raw`A\par{\field{\*\fldinst { EQ \\f(1,2)}}{\fldrslt }}\sect B`,
      "A<br>B",
    ],
    ["text as long as the last line", String.raw`A\par\line AAAAA\sect B`, "A<br><br>AAAAA<br>B"],
  ])("breaks RTF text once at a section or column break after %s", (_name, source, expected) => {
    const result = openRtf(bytes(String.raw`{\rtf1 ` + source + "}"));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${expected}</p>`);
  });

  // The engine copies a string built from pieces each time its characters are read, so reading the
  // page for each break or field makes the time grow with the square of the file size.
  it.each([
    ["section breaks", String.raw`word\sect `],
    ["column breaks", String.raw`word\column `],
    ["nested rows", String.raw`\nestrow a\cell\row `],
    [
      "footnotes",
      String.raw`word\line{\super\chftn}{\footnote\chftn note\page more\line}\sect\pard\pagebb0 `,
    ],
    ["equations", String.raw`word{\field{\*\fldinst { EQ \\f(1,2)}}{\fldrslt }}\par `],
  ])("does not read the RTF page again for its %s", (_name, unit) => {
    const count = 50;
    const source = String.raw`{\rtf1 ` + unit.repeat(count) + "}";
    const read: number[] = [];
    const spies = (["endsWith", "slice", "substring", "replaceAll", "at"] as const).map(
      (method) => {
        const original = String.prototype[method] as (...args: unknown[]) => unknown;
        return vi.spyOn(String.prototype, method).mockImplementation(function (
          this: string,
          ...args: unknown[]
        ) {
          const value = String(this);
          if (!source.includes(value)) read.push(value.length);
          return original.apply(value, args);
        } as never);
      },
    );
    let result;
    try {
      result = openRtf(bytes(source));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html.length).toBeGreaterThan(count * 5);
    expect(Math.max(0, ...read)).toBeLessThan(count * 2);
  });

  describe("rich text paragraphs, notes and raised text", () => {
    const html = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages.map((page) =>
        page.html.replaceAll("<p data-rtf-whitespace>", "<p>").replace(/^<p>(.*?)<\/p>/s, "$1"),
      );
    };

    it.each([
      [
        "strikethrough, superscript and subscript",
        String.raw`{\strike old} \strike on\strike0  off \striked1 dbl\striked0  plain x\super 2\nosupersub+H\sub 2\super+\nosupersub O {\sub scoped} \strike\super both\plain  reset`,
        "<s>old</s> <s>on</s> off <s>dbl</s> plain x<sup>2</sup>+H<sub>2</sub><sup>+</sup>O <sub>scoped</sub> <sup><s>both</s></sup> reset",
      ],
      [
        "text LibreOffice raises and lowers",
        String.raw`{\pard x}{{\*\updnprop8000}\up8 2}{ and H}{{\*\updnprop8000}\dn2 2}{O, then {\up0 level} again.}\par`,
        "x<sup>2</sup> and H<sub>2</sub>O, then level again.<br>",
      ],
      ["a zero-width no-break", String.raw`kit 42-\zwnbo A`, "kit 42-\u2060A"],
    ])("shows %s", (_name, source, expected) => {
      expect(html(String.raw`{\rtf1\ansi ` + source + "}")).toEqual([expected]);
    });

    it.each([
      [
        // LibreOffice marks the footnote destination with \\*; Word does not.
        "LibreOffice",
        String.raw`{\pard Body}{{\super \chftn{\*${"\r\n".repeat(40)}\footnote \chftn\pard\plain \s24\fi-340{` +
          "\n" +
          String.raw`\tab Note.}}}}{ goes on.}\par`,
        ["Body<sup>1</sup> goes on.<br><hr><p><sup>1</sup>\tNote.</p>"],
      ],
      [
        "Word",
        String.raw`Body{\cs16\super \chftn }{\footnote \pard\plain {\cs16\super \chftn } One.} and{\chftn}{\footnote\pard {\chftn} Two.}\par`,
        [
          "Body<sup>1</sup> and<sup>2</sup><br><hr><p><sup>1</sup> One.</p><p><sup>2</sup> Two.</p>",
        ],
      ],
      [
        "a page break in the note",
        String.raw`Body{\footnote First\par\page Second\par\pard\pagebb Third}`,
        ["Body<hr><p>First<br>Second<br>Third</p>"],
      ],
      [
        "a note in a table",
        String.raw`\trowd\cellx2000\intbl Body{\footnote First\par Second}\line On\cell\row`,
        ["Body On\t<br><hr><p>First<br>Second</p>"],
      ],
      [
        "lines around a note, before their paragraph is known to be in a table",
        String.raw`\pard A\line B{\footnote N\line M}\intbl C\cell\row`,
        ["A BC\t<br><hr><p>N<br>M</p>"],
      ],
      [
        "a last page with only a note",
        String.raw`Body\page{\footnote First}`,
        ["Body", "<hr><p>First</p>"],
      ],
      [
        "a hidden note and a note in a note",
        String.raw`A{\v\footnote hidden}{\footnote B{\footnote C}D}E`,
        ["AE<hr><p>BD</p>"],
      ],
      [
        "a break before and after the note",
        String.raw`A\par{\footnote N\par}\sect B`,
        ["A<br>B<hr><p>N<br></p>"],
      ],
    ])("keeps footnotes after the page text: %s", (_name, source, expected) => {
      const pages = html(String.raw`{\rtf1\ansi ` + source + "}");
      expect(pages.map((page) => page.replace("</p><hr>", "<hr>"))).toEqual(expected);
    });

    it("counts footnotes and the text around them against the preview size limit", () => {
      const text = "a".repeat(1000);
      const part = `${text}{\\footnote ${text}}`;
      expect(() => openRtf(bytes(`{\\rtf1 ${part.repeat(4000)}}`))).not.toThrow();
      // Quotes take six characters of markup, so this stays under the file size limit.
      const quotes = '"'.repeat(700_000);
      expect(() => openRtf(bytes(`{\\rtf1 ${quotes}{\\footnote ${quotes}}}`))).toThrow(
        expect.objectContaining({ code: "rtf-too-much-content" }),
      );
    });

    it.each([
      [
        String.raw`\pard\plain\pagebb First\par\pard\plain Same\par\pard\plain\pagebb Second\par`,
        ["First<br>Same<br>", "Second<br>"],
      ],
      // The property lasts until \\pard, so later paragraphs also start new pages.
      [
        String.raw`\pard\pagebb One\par Two\par{\b Three}\par\pard Close`,
        ["One<br>", "Two<br>", "<strong>Three</strong><br>Close"],
      ],
      [String.raw`\pard\pagebb A\par\line B\par\par\pard C`, ["A<br>", "<br>B<br>", "<br>C"]],
      [String.raw`\pard\pagebb A\par\chftn B`, ["A<br>", "<sup>1</sup>B"]],
      [String.raw`\pard\pagebb A\par\pagebb0 B`, ["A<br>B"]],
      // A group scopes the property.
      [String.raw`\pard A\par{\pagebb B\par}C`, ["A<br>", "B<br>C"]],
      [String.raw`\pard\pagebb A\par{\pard B\par}C`, ["A<br>B<br>", "C"]],
      [String.raw`\pard\pagebb A\par{\pard}B`, ["A<br>", "B"]],
      [String.raw`\pard A\par{\pagebb}B\par C`, ["A<br>B<br>C"]],
      [String.raw`\pard X\par\pard\pagebb A{\pagebb}B`, ["X<br>", "AB"]],
      // A row, section or column break has no \\par, so its next paragraph still breaks.
      [String.raw`\pard A\sect\sectd\pard\pagebb B`, ["A<br>", "B"]],
      [String.raw`\pard A\column\pard\pagebb B`, ["A<br>", "B"]],
      [String.raw`\pard\intbl A\cell\row\pard\pagebb B`, ["A\t<br>", "B"]],
      // The paragraphs of a cell stay in their row.
      [String.raw`\pard X\par\pard\intbl\pagebb A\par B\cell\row`, ["X<br>", "A B\t<br>"]],
      // A text box is part of the paragraph that holds it.
      [
        String.raw`\pard X\par\pagebb{\shptxt\pard\pagebb In\par box\par}Tail`,
        ["X<br>", "In<br>box<br>Tail"],
      ],
      [
        String.raw`\pard X\par\pagebb{\field{\*\fldinst EQ \\o\\ad(\\s\\up 9(b),a)}{\fldrslt }}`,
        ["X<br>", "<ruby>a<rt>b</rt></ruby>"],
      ],
    ])("starts RTF pages at paragraphs with a page break before: %s", (source, expected) => {
      expect(html(String.raw`{\rtf1` + source + "}")).toEqual(expected);
    });

    it("opens an RTF file with more page-break paragraphs than the page limit", () => {
      const pages = html(String.raw`{\rtf1\pagebb ` + String.raw`A\par `.repeat(600) + "}");
      expect(pages).toHaveLength(500);
      expect(pages.at(-1)).toBe("A<br>".repeat(101));
    });
  });

  it("separates text at Word's position tabs in rich text", () => {
    const tabs = ["pmartabql", "pmartabqc", "pmartabqr", "pindtabql", "pindtabqc", "pindtabqr"];
    const result = openRtf(bytes(String.raw`{\rtf1 A${tabs.map((tab) => `\\${tab} B`).join("")}}`));
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>A${"\tB".repeat(tabs.length)}</p>`);
  });

  it("keeps unescaped high bytes in RTF text, across line breaks and skipped fallbacks", () => {
    const source = String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}one ${"\x80\xe9"}${"\r\n"}${"\x95"}\par\u8364${"\x80"}{\v secret}two}`;
    const result = openRtf(Uint8Array.from(source, (char) => char.charCodeAt(0)).buffer);
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>one \u20ac\u00e9\u2022<br>\u20actwo</p>",
    );
  });

  it("shows the chosen entry of an RTF drop-down form field that caches no result", () => {
    const field = (form: string, result: string) =>
      String.raw`{\field{\*\fldinst { FORMDROPDOWN {\*\formfield{\fftype2${form}}}}}{\fldrslt ${result}}}`;
    const html = (source: string) => {
      const result = openRtf(bytes(String.raw`{\rtf1\ansi ${source}\par}`));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    expect(
      html(
        [
          `Colour ${field(String.raw`\ffhaslistbox1\ffres1{\*\ffl Red}{\*\ffl Gr\'fcn}`, "{}")}`,
          `size ${field(String.raw`\ffres25\ffdefres1{\*\ffl Small}{\*\ffl Large}`, "")}`,
          `cached ${field(String.raw`\ffres0{\*\ffl Old}{\*\ffl New}`, String.raw`{\b New}`)}`,
          `hidden {\\v${field(String.raw`\ffres0{\*\ffl secret}`, "")}}end`,
        ].join(", "),
      ),
    ).toBe(
      "<p data-rtf-whitespace>Colour Grün, size Large, cached <strong>New</strong>, hidden end<br></p>",
    );
    // A damaged length in the cached result is reported, as it is outside a drop-down field.
    expect(() => html(field(String.raw`\ffres0{\*\ffl Red}`, String.raw`\bin-6 `))).toThrow(
      expect.objectContaining({ code: "rtf-binary-data" }),
    );
  });

  it("shows the characters Word saved as Symbol fields with an empty result", () => {
    const symbol = (code: string, result: string) =>
      String.raw`{\field{\*\fldinst SYMBOL ${code} \\s 12}{\fldrslt${result}}}`;
    const result = openRtf(
      bytes(
        String.raw`{\rtf1\ansi\deff0{\fonttbl{\f0 Times New Roman;}{\f3\fcharset2 Symbol;}}` +
          // Word wraps long lines inside the field code.
          String.raw`TdS ${symbol(String.raw`179 \\f "Symbol"`, String.raw`\f3\fs24`)} dQ, {\b ${symbol('109 \\\\f "S\r\nymbol"', String.raw`\f3\fs17`)}}-law, ` +
          // A result that writes its own character is not doubled, and hidden fields stay hidden.
          symbol(String.raw`179 \\f "Symbol"`, String.raw`\uc0\u8805`) +
          String.raw`{\v ${symbol(String.raw`98 \\f "Symbol"`, String.raw`\f3`)}} end}`,
      ),
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p data-rtf-whitespace>TdS \u2265 dQ, <strong>\u03bc</strong>-law, \u2265 end</p>",
    );
  });

  it("shows RTF runs that star their character style unless the style hides them", () => {
    const html = (source: string) => {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    // OpenOffice and StarWriter write `\*\csN` inside a text run, not only in the stylesheet.
    expect(
      html(
        String.raw`{\rtf1\ansi{\stylesheet{\*\cs7\b Strong;}}\pard\plain Payment due {\loch\i0\b0\*\cs7\cf0 within 14 days}.{\*\csother skipped}\par}`,
      ),
    ).toBe("<p data-rtf-whitespace>Payment due within 14 days.<br></p>");
    expect(
      html(
        String.raw`{\rtf1\ansi{\stylesheet{\*\cs8\v Hidden;}{\*\cs9\deleted Deleted;}{\*\cs10\sbasedon8 Based;}{\*\cs11\sbasedon8\v0 Shown;}}Total: {\*\cs8 draft }{\*\cs9 $500 }{\*\cs10 note }{\cs8\v0 $700}{\*\cs11  net}\cs8{ gone}\cs7 .}`,
      ),
    ).toBe("<p data-rtf-whitespace>Total: $700 net.</p>");
  });

  it("decodes declared rich text code pages for raw bytes and escaped byte runs", () => {
    const input = new TextEncoder().encode(
      String.raw`{\rtf1\ansi\ansicpg1251 A \'c0\par\ansicpg932\'82\'a0}`,
    );
    input[input.indexOf(65)] = 0xc0;
    const result = openRtf(input.buffer);
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>А А<br>あ</p>");
    for (const header of [String.raw`\mac`, String.raw`\mac\ansicpg10000`]) {
      const mac = openRtf(bytes(String.raw`{\rtf1` + header + String.raw` Caf\'8e Cr\'8fme}`));
      if (mac.type !== "document") throw new Error("Expected document");
      expect(mac.pages[0]!.html).toBe("<p data-rtf-whitespace>Café Crème</p>");
    }
    for (const [rtf, expected] of [
      [String.raw`{\rtf1\ansi\ansicpg0 Caf\'e9}`, "<p data-rtf-whitespace>Café</p>"],
      [
        String.raw`{\rtf1\ansi\ansicpg866 \'8f\'e0\'a8\'a2\'a5\'e2}`,
        "<p data-rtf-whitespace>Привет</p>",
      ],
      [
        String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl\f0\froman\fcharset0 Times-Roman;}\f0 \'805 caf\'e9}`,
        "<p data-rtf-whitespace>€5 café</p>",
      ],
      [
        String.raw`{\rtf1\mac\ansicpg10000{\fonttbl\f0\fnil\fcharset0 LucidaGrande;}\f0 pridr\'9eana}`,
        "<p data-rtf-whitespace>pridržana</p>",
      ],
      [
        String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl{\f0\fnil\fcharset0\cpg1251 Arial;}{\f1\fnil\fcharset204 Arial{\*\fontfile\cpg1252 arial.ttf};}}\f0 \'cf\'f0\'e8\f1\'e2\'e5\'f2}`,
        "<p data-rtf-whitespace>Привет</p>",
      ],
      [
        String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251\fcharset1 A;}}\f0 \'df}`,
        "<p data-rtf-whitespace>Я</p>",
      ],
      [
        String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251 A;}{\f0\fcharset0 B;}}\f0 \'df}`,
        "<p data-rtf-whitespace>ß</p>",
      ],
    ] as const) {
      const decoded = openRtf(bytes(rtf));
      if (decoded.type !== "document") throw new Error("Expected document");
      expect(decoded.pages[0]!.html).toBe(expected);
    }
    expect(() => openRtf(bytes(String.raw`{\rtf1\ansicpg99999 text}`))).toThrow(
      expect.objectContaining({ code: "rtf-code-page" }),
    );
  });

  it("decodes Mac Cyrillic RTF text with the Microsoft CP10007 mapping", () => {
    const macCyrillic = String.raw`\'8f\'f0\'e8 \'a2\'b6\'ff`;
    for (const source of [
      String.raw`{\rtf1\ansi\ansicpg10007 ${macCyrillic}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset89 Mac;}}\f0 ${macCyrillic}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg10007 Mac;}}\f0 ${macCyrillic}}`,
    ]) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>При ¢∂¤</p>");
    }
  });

  it("decodes KOI8-R and KOI8-U RTF text from document and font code pages", () => {
    for (const [source, text] of [
      [String.raw`{\rtf1\ansi\ansicpg20866 \'f0\'d2\'c9}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg20866 K;}}\f0 \'f0\'d2\'c9}`, "При"],
      [String.raw`{\rtf1\ansi\ansicpg21866 \'a6\'a7}`, "ії"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg21866 K;}}\f0 \'a6\'a7}`, "ії"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("decodes DOS RTF text from document and font code pages", () => {
    const dos = String.raw`R\'82sum\'82: Price 10\'9b`;
    for (const [source, text] of [
      [String.raw`{\rtf1\pc ${dos}}`, "Résumé: Price 10¢"],
      [String.raw`{\rtf1\ansi\ansicpg437 ${dos}}`, "Résumé: Price 10¢"],
      [String.raw`{\rtf1\pca ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi\ansicpg850 ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg850 D;}}\f0 ${dos}}`, "Résumé: Price 10ø"],
      [String.raw`{\rtf1\ansi\ansicpg852 Hello, \'9d\'a2d\'ab!}`, "Hello, Łódź!"],
      [String.raw`{\rtf1\ansi\ansicpg850{\fonttbl{\f1\cpg852 D;}}{\f1 \'9d}\'9d}`, "ŁØ"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("keeps a UTF-8 U+FEFF that starts a formatted run", () => {
    for (const source of [
      String.raw`{\rtf1\ansi\ansicpg65001 A{\b \'ef\'bb\'bfB}}`,
      String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg65001 U;}}\f0 A{\b \'ef\'bb\'bfB}}`,
      String.raw`{\rtf1\ansi\ansicpg65001{\fonttbl{\f0\fcharset1 U;}}\f0 A{\b \'ef\'bb\'bfB}}`,
    ]) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe("<p data-rtf-whitespace>A<strong>\uFEFFB</strong></p>");
    }
  });

  it("resolves RTF font and document code pages", () => {
    for (const [source, text] of [
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset1 A;}}\ansicpg1251\f0 \'cf\'f0\'e8}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\fcharset204\fcharset1 A;}}\ansicpg1250\f0 \'e8}`, "č"],
      [String.raw`{\rtf1\ansi\ansicpg1251{\fonttbl{\f0\fcharset0 A;}}\f0 \'cf\'f0\'e8}`, "Ïðè"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251\fcharset1 A;}}\f0 \'df}`, "Я"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg1251 A;}{\f0\fcharset0 B;}}\f0 \'df}`, "ß"],
      [String.raw`{\rtf1\ansi\ansicpg54936 \'81\'30\'84\'36}`, "\u00a5"],
      [String.raw`{\rtf1\ansi\ansicpg28595 \'bf\'e0\'d8}`, "При"],
      [String.raw`{\rtf1\ansi{\fonttbl{\f0\cpg28592 I;}}\f0 \'e8}`, "č"],
      [String.raw`{\rtf1\mac\ansicpg10001 \'93\'fa\'96\'7b\'a0ABC}`, "日本\u00a0ABC"],
      [String.raw`{\rtf1\mac{\fonttbl{\f0\fcharset78 Osaka;}}\f0 \'93\'fa\'96\'7b}`, "日本"],
      [String.raw`{\rtf1\mac{\fonttbl{\f0\fcharset102 S;}}\f0 \'d6\'d0\'fdA}`, "中©A"],
    ] as const) {
      const result = openRtf(bytes(source));
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`<p data-rtf-whitespace>${text}</p>`);
    }
  });

  it("keeps raised and lowered numbers in ODS cells", async () => {
    // LibreOffice Calc saves a raised or lowered character as a span with an automatic text style.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Units"><table:table-row><table:table-cell office:value-type="string"><text:p>10 m<text:span text:style-name="T1">2</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>H<text:span text:style-name="T2">2</text:span>O</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["10 m²", "H₂O"]);
  });

  it("keeps a raised or lowered ODS number whose span ends in a space", async () => {
    // LibreOffice Calc keeps a space formatted with the number inside the same span.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Units"><table:table-row><table:table-cell office:value-type="string"><text:p>10<text:span text:style-name="T1">6 </text:span>requests, H<text:span text:style-name="T2">2 </text:span>gas</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["10⁶ requests, H₂ gas"]);
  });

  it("keeps raised and lowered ion charges in ODS cells", async () => {
    // LibreOffice Calc saves a raised charge such as the 2+ of Ca²⁺ as one span with a text style.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="super 58%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:text-position="sub 58%"/></style:style><style:style style:name="T3" style:family="text"><style:text-properties style:text-position="0% 100%"/></style:style></office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Ions"><table:table-row><table:table-cell office:value-type="string"><text:p>Ca<text:span text:style-name="T1">2+</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>Na<text:span text:style-name="T1">+</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>SO<text:span text:style-name="T2">4</text:span><text:span text:style-name="T1">2−</text:span></text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>a<text:span text:style-name="T1"><text:span text:style-name="T3">+</text:span></text:span>b</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>x<text:span text:style-name="T1"><text:span text:style-name="T1">2</text:span><text:span text:style-name="T3">+</text:span></text:span>y</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["Ca²⁺", "Na⁺", "SO₄²⁻", "a+b", "x²+y"]);
  });

  it("resolves scoped ODF namespaces and explicit spreadsheet whitespace", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><o:body><o:spreadsheet><t:table t:name="Accounts &amp; names"><t:table-row><t:table-cell><p xmlns="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:x="urn:oasis:names:tc:opendocument:xmlns:text:1.0">Account<s/>Name<s x:c="3"/>A<tab/>B<line-break/>C &amp; <![CDATA[&amp;]]></p></t:table-cell></t:table-row></t:table></o:spreadsheet></o:body></o:document-content>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.name).toBe("Accounts & names");
    expect(result.sheets[0]!.rows[0]).toEqual(["Account Name   A\tB\nC & &amp;"]);
  });

  it("stops repeated slide images before encoding beyond the output budget", async () => {
    const pixels = new Uint8Array(4 * 1024 * 1024);
    pixels.set(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const archive = new JSZip()
      .file(
        "content.xml",
        '<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:d="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:l="http://www.w3.org/1999/xlink"><o:body>' +
          '<d:page><d:image l:href="picture.png"/></d:page>'.repeat(500) +
          "</o:body></o:document-content>",
      )
      .file("picture.png", pixels);
    const image = archive.file("picture.png")!;
    const read = vi.spyOn(image, "async");
    await expect(openDocument(archive, "odp")).rejects.toMatchObject({
      code: "rendered-too-large",
    });
    expect(read.mock.calls.filter(([type]) => type === "base64")).toHaveLength(2);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("shows the saved equation or JSON that a notebook output only labels", () => {
    const big = "a".repeat(256_001);
    const label = (name: string) => `<IPython.core.display.${name} object>`;
    for (const [data, text] of [
      [
        { "text/plain": label("Math"), "text/latex": ["$\\displaystyle ", "x^2$"] },
        "$\\displaystyle x^2$",
      ],
      [{ "text/plain": label("Latex"), "text/latex": "$y$" }, "$y$"],
      [{ "text/plain": "x**2", "text/latex": "$x^{2}$" }, "x**2"],
      [{ "text/latex": ["$$\\frac{a}", "{b}$$"] }, "$$\\frac{a}{b}$$"],
      [
        { "text/plain": label("JSON"), "application/json": { rows: ["a", "b"] } },
        '{"rows":["a","b"]}',
      ],
      [{ "text/plain": label("JSON"), "application/json": big }, label("JSON")],
      [{ "text/plain": label("Latex"), "text/latex": big }, label("Latex")],
      [{ "application/json": ["a", "b"] }, '["a","b"]'],
    ] as const) {
      const cell = {
        cell_type: "code",
        source: "",
        outputs: [{ output_type: "display_data", data }],
      };
      expect(
        openNotebook(bytes(JSON.stringify({ nbformat: 4, metadata: {}, cells: [cell] }))),
      ).toMatchObject({ cells: [{ outputs: [{ kind: "text", text }] }] });
    }
  });

  it("reads saved notebook cells and preferred outputs without executing code", () => {
    const result = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          metadata: { language_info: { name: "python" } },
          cells: [
            { cell_type: "markdown", source: ["# Results"] },
            {
              cell_type: "markdown",
              source: ["![plot](attachment:plot.png)"],
              attachments: {
                "plot.png": { "image/png": ["iVBORw0KGgoAAAAN\n", "SUhEUgAAAAIAAAAB"] },
                "damaged.png": { "image/png": "not base64" },
                "large.png": { "image/png": "a".repeat(4 * 1024 * 1024 + 4) },
              },
            },
            {
              cell_type: "code",
              source: ["print(42)"],
              outputs: [
                { output_type: "stream", text: ["\n  "] },
                { output_type: "display_data", data: {} },
                { data: { "text/html": [""] } },
                { data: { "text/html": [], "text/plain": "array fallback" } },
                { data: { "text/html": "", "text/plain": "\u001b[1mstring fallback\u001b[0m" } },
                { data: { "text/html": "  ", "text/plain": "space fallback" } },
                { output_type: "stream", text: ["\u001b[", "32m42\u001b[0m\n"] },
                {
                  output_type: "stream",
                  name: "stderr",
                  text: ["\r 10%|#         |", "\r100%|##########|\n", "done\r\n", "🚀 ready\rX\n"],
                },
                { data: { "text/html": ["<b>Results</b>"], "text/plain": ["Results"] } },
                { output_type: "display_data", data: { "text/markdown": ["| a |\n", "|---|"] } },
                { data: { "text/plain": "plain wins", "text/markdown": "**markdown**" } },
                { data: { "text/plain": "", "text/markdown": "**ready**" } },
                {
                  data: {
                    "text/plain":
                      "\u001b[0m\u001b[2K\u001b[?25l\u001b]0;title\u0007\u001b]0;title\u001b\\",
                    "text/markdown": "ANSI fallback",
                  },
                },
                ...["**saved markdown**", " ", "a".repeat(256_001)].map((markdown) => ({
                  data: {
                    "text/plain": "<IPython.core.display.Markdown object>",
                    "text/markdown": markdown,
                  },
                })),
                {
                  data: {
                    "image/svg+xml": ['<svg xmlns="http://www.w3.org/2000/svg">', "<g/></svg>"],
                    "text/plain": "<graphviz.graphs.Digraph>",
                  },
                },
                {
                  data: {
                    "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg"><g>',
                    "text/plain": "cut-off SVG label",
                  },
                },
                {
                  data: {
                    "image/svg+xml":
                      '<!DOCTYPE svg [<!ENTITY e "boom">]><svg xmlns="http://www.w3.org/2000/svg">&e;</svg>',
                    "text/plain": "SVG with entities",
                  },
                },
                {
                  data: {
                    "image/png": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
                    "text/plain": "cut-off PNG label",
                  },
                },
                {
                  data: {
                    "image/png": "iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
                    "text/plain": "a".repeat(256_001),
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(result).toEqual({
      type: "notebook",
      language: "python",
      cells: [
        { kind: "markdown", source: "# Results", outputs: [] },
        {
          kind: "markdown",
          source: "![plot](attachment:plot.png)",
          images: new Map([["plot.png", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB"]]),
          outputs: [],
        },
        {
          kind: "code",
          source: "print(42)",
          outputs: [
            { kind: "text", text: "array fallback" },
            { kind: "text", text: "string fallback" },
            { kind: "text", text: "space fallback" },
            { kind: "text", text: "42\n" },
            { kind: "text", text: "100%|##########|\ndone\nX ready\n" },
            { kind: "html", text: "<b>Results</b>" },
            { kind: "text", text: "| a |\n|---|" },
            { kind: "text", text: "plain wins" },
            { kind: "text", text: "**ready**" },
            { kind: "text", text: "ANSI fallback" },
            { kind: "text", text: "**saved markdown**" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            { kind: "text", text: "<IPython.core.display.Markdown object>" },
            {
              kind: "image",
              text: `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>')}`,
              fallback: "<graphviz.graphs.Digraph>",
            },
            { kind: "text", text: "cut-off SVG label" },
            { kind: "text", text: "SVG with entities" },
            {
              kind: "image",
              text: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
              fallback: "cut-off PNG label",
            },
            {
              kind: "image",
              text: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAB",
              fallback: "",
            },
          ],
        },
      ],
    });
    for (const name of ["", "Питон"]) {
      const blank = { nbformat: 4, metadata: { language_info: { name } }, cells: [] };
      expect(openNotebook(bytes(JSON.stringify(blank)))).toMatchObject({ language: "text" });
    }
    const kernelspec = { name: "python3", display_name: "Python 3", language: "python" };
    for (const [metadata, language] of [
      [{ kernelspec }, "python"],
      [{ language_info: { name: "" }, kernelspec }, "python"],
      [{ language_info: { name: "python" }, kernelspec: { language: "r" } }, "python"],
      [{ kernelspec: { name: "Python3" } }, "python"],
      [{ kernelspec: { name: "julia-1.11", display_name: "Julia 1.11" } }, "julia"],
      [{ kernelspec: { name: "Julia" } }, "julia"],
      [{ language_info: { name: "python" }, kernelspec: { name: "julia-1.11" } }, "python"],
      [{ kernelspec: { name: "juliaish-1.0" } }, "text"],
      [{ kernelspec: { name: { toString: null } } }, "text"],
      [{ language_info: { name: { toString: null } }, kernelspec: { language: "r" } }, "r"],
    ] as const) {
      expect(
        openNotebook(bytes(JSON.stringify({ nbformat: 4, metadata, cells: [] }))),
      ).toMatchObject({ language });
    }
    // IPython traceback frames can omit trailing newlines or place ANSI resets after them.
    const failed = openNotebook(
      bytes(
        JSON.stringify({
          nbformat: 4,
          cells: [
            {
              cell_type: "code",
              source: "fail()",
              outputs: [
                {
                  output_type: "error",
                  traceback: [
                    "-----",
                    "ValueError    Traceback (most recent call last)",
                    "Cell In[1], line 4\n----> 4 fail()\n",
                    "Cell In[1], line 2, in fail()\n----> 2     raise ValueError()\n",
                    "ValueError: preview proof",
                  ],
                },
                {
                  output_type: "error",
                  traceback: [
                    "Traceback (most recent call last):\n",
                    "  Cell In[2], line 5\n    fail()\n",
                    "ValueError: preview proof\n",
                  ],
                },
                {
                  output_type: "error",
                  traceback: [
                    "\u001b[31mTraceback (most recent call last):\n\u001b[0m",
                    "\u001b[38:2::255:0:0mCell In[3], line 1\n----> 1 fail()\n\u001b[0m\u001b[39m",
                    "\u001b[31mValueError: preview proof\u001b[0m",
                    "final entry",
                  ],
                },
                {
                  output_type: "error",
                  ename: "ZeroDivisionError",
                  evalue: "division by zero",
                  traceback: [],
                },
                {
                  output_type: "error",
                  evalue: "\u001b[31mbad input\u001b[0m",
                  traceback: [],
                },
                {
                  output_type: "error",
                  ename: "RuntimeError",
                  evalue: "kernel reset",
                  traceback: ["\u001b[31m\u001b[0m", "  \n"],
                },
              ],
            },
          ],
        }),
      ),
    );
    if (failed.type !== "notebook") throw new Error("Expected notebook");
    expect(failed.cells[0]!.outputs).toEqual([
      {
        kind: "text",
        text: "-----\nValueError    Traceback (most recent call last)\nCell In[1], line 4\n----> 4 fail()\nCell In[1], line 2, in fail()\n----> 2     raise ValueError()\nValueError: preview proof",
      },
      {
        kind: "text",
        text: "Traceback (most recent call last):\n  Cell In[2], line 5\n    fail()\nValueError: preview proof\n",
      },
      {
        kind: "text",
        text: "Traceback (most recent call last):\nCell In[3], line 1\n----> 1 fail()\nValueError: preview proof\nfinal entry",
      },
      { kind: "text", text: "ZeroDivisionError: division by zero" },
      { kind: "text", text: "bad input" },
      { kind: "text", text: "RuntimeError: kernel reset" },
    ]);
    expect(() => openNotebook(bytes('{"nbformat":3,"cells":[]}'))).toThrow(
      expect.objectContaining({ code: "notebook-unsupported" }),
    );
    expect(() =>
      openNotebook(
        bytes(JSON.stringify({ nbformat: 4, cells: Array.from({ length: 501 }, () => ({})) })),
      ),
    ).toThrow(expect.objectContaining({ code: "notebook-unsupported" }));
  });

  it("renders ODT and ODP JPEGs with metadata larger than 256 KiB", async () => {
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      ...Array.from({ length: 5 }, () => metadata),
      Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 35, 0, 33]),
    ]);
    for (const [kind, body] of [
      [
        "odt",
        '<office:text><text:p><draw:frame><draw:image l:href="photo.jpg"/><s:title>Photo</s:title></draw:frame></text:p></office:text>',
      ],
      [
        "odp",
        '<office:presentation><draw:page><draw:frame><draw:image l:href="photo.jpg"/><s:title>Photo</s:title></draw:frame></draw:page></office:presentation>',
      ],
    ] as const) {
      const archive = new JSZip()
        .file(
          "content.xml",
          '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:l="http://www.w3.org/1999/xlink" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">' +
            `<office:body>${body}</office:body></office:document-content>`,
        )
        .file("photo.jpg", jpeg);
      const result = await openDocument(archive, kind);
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toMatch(
        /<img src="data:image\/jpeg;base64,[^"]+" alt="Photo">/,
      );
    }
  });

  it("shows notebook JPEGs whose size follows more than 256 KiB of metadata", () => {
    const metadata = Buffer.alloc(65_537);
    metadata.set([0xff, 0xe2, 0xff, 0xff]);
    const image = (width: number) =>
      Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        ...Array.from({ length: 5 }, () => metadata),
        Buffer.from([0xff, 0xc0, 0, 11, 8, width >> 8, width & 255, width >> 8, width & 255]),
        Buffer.from([1, 1, 0x11, 0, 0xff, 0xd9]),
      ]).toString("base64");
    const outputs = (jpeg: string) => {
      const result = openNotebook(
        bytes(
          JSON.stringify({
            nbformat: 4,
            cells: [
              {
                cell_type: "code",
                source: "",
                outputs: [
                  {
                    output_type: "display_data",
                    data: { "image/jpeg": jpeg, "text/plain": "Photo" },
                  },
                ],
              },
            ],
          }),
        ),
      );
      if (result.type !== "notebook") throw new Error("Expected notebook");
      return result.cells[0]!.outputs;
    };
    expect(outputs(image(20))).toEqual([
      { kind: "image", text: `data:image/jpeg;base64,${image(20)}`, fallback: "Photo" },
    ]);
    expect(outputs(image(60_000))).toEqual([{ kind: "text", text: "Photo" }]);
  });

  it("bounds repeated OpenDocument spreadsheet cells and keeps sheet names and values", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"><text:p>Research &amp; design</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "ods");
    expect(result.type).toBe("ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.name).toBe("Budget");
    expect(result.sheets[0]!.truncated).toBe(true);
    expect(result.sheets[0]!.rows).toHaveLength(500);
    expect(result.sheets[0]!.rows[0]).toHaveLength(50);
    expect(result.sheets[0]!.rows[0]![0]).toBe("Research & design");
  });

  it("hides ODS values kept in cells a merge covers", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Merged">' +
        '<table:table-row><table:table-cell table:number-columns-spanned="4" table:number-rows-spanned="2"><text:p>Total</text:p></table:table-cell><table:covered-table-cell office:value-type="float" office:value="2"><text:p>2</text:p></table:covered-table-cell><table:covered-table-cell table:number-columns-repeated="2"/><table:table-cell><text:p>Lead</text:p></table:table-cell></table:table-row>' +
        '<table:table-row><table:covered-table-cell office:value-type="string" office:string-value="Below"/><table:covered-table-cell table:number-columns-repeated="3"/><table:table-cell><text:p>Q2</text:p></table:table-cell></table:table-row>' +
        "</table:table></office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([
      ["Total", "", "", "", "Lead"],
      ["", "", "", "", "Q2"],
    ]);
  });

  it("keeps the text of shapes anchored to an ODS cell out of its value", async () => {
    const inlineShape =
      '<draw:frame text:anchor-type="as-char"><draw:text-box><text:p>Recount on Monday</text:p></draw:text-box></draw:frame>';
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:spreadsheet><table:table table:name="Stock">' +
        '<table:table-row><table:table-cell><text:p>Apples</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="42"><text:p>42</text:p><draw:custom-shape table:end-cell-address="Stock.D4"><text:p>Recount on Monday</text:p></draw:custom-shape></table:table-cell></table:table-row>' +
        '<table:table-row><table:table-cell><text:p>Pears</text:p></table:table-cell><table:table-cell><draw:frame table:end-cell-address="Stock.D6"><draw:text-box><text:p>Supplier late</text:p></draw:text-box></draw:frame></table:table-cell></table:table-row>' +
        `<table:table-row><table:table-cell><text:p>Plums</text:p></table:table-cell><table:table-cell><text:list><text:list-item><text:p>Low<text:s/><text:span>${inlineShape}stock</text:span></text:p></text:list-item></text:list></table:table-cell></table:table-row>` +
        `<table:table-row><table:table-cell><text:p>Figs</text:p></table:table-cell><table:table-cell office:value-type="string" office:string-value="Available"><text:p>${inlineShape}</text:p><text:p>${inlineShape}</text:p></table:table-cell></table:table-row>` +
        "</table:table></office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([
      ["Apples", "42"],
      ["Pears"],
      ["Plums", "Low stock"],
      ["Figs", "Available"],
    ]);
  });

  it("hides ODS sheets whose table style sets table:display to false", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>` +
        '<style:style style:name="ta1" style:family="table"><style:table-properties table:display="true"/></style:style>' +
        '<style:style style:name="ta2" style:family="table"><style:table-properties table:display="false"/></style:style>' +
        '<style:style style:name="ta_extref" style:family="table"><style:table-properties table:display="false"/></style:style>' +
        "</office:automatic-styles><office:body><office:spreadsheet>" +
        '<table:table table:name="Summary" table:style-name="ta1"><table:table-row><table:table-cell><text:p>Visible</text:p></table:table-cell></table:table-row></table:table>' +
        '<table:table table:name="Private" table:style-name="ta2"><table:table-row><table:table-cell><text:p>Secret</text:p></table:table-cell></table:table-row></table:table>' +
        '<table:table table:name="Notes"><table:table-row><table:table-cell><text:p>Plain</text:p></table:table-cell></table:table-row></table:table>' +
        `<table:table table:name="'file:///rates.ods'#Rates" table:style-name="ta_extref"><table:table-source table:mode="copy-results-only" table:table-name="Rates"/><table:table-row><table:table-cell><text:p>Cached</text:p></table:table-cell></table:table-row></table:table>` +
        "</office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets.map((sheet) => sheet.name)).toEqual(["Summary", "Notes"]);
    expect(result.sheets[0]!.rows).toEqual([["Visible"]]);
    const hiddenOnly = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>` +
        '<style:style style:name="ta2" style:family="table"><style:table-properties table:display="false"/></style:style>' +
        '</office:automatic-styles><office:body><office:spreadsheet><table:table table:name="Only" table:style-name="ta2"/></office:spreadsheet></office:body></office:document-content>',
    );
    await expect(openDocument(hiddenOnly, "ods")).rejects.toMatchObject({
      _tag: "PreviewError",
      code: "ods-sheet-count",
    });
  });

  it("hides ODS rows and columns that Calc hides or filters out", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Staff">' +
        '<table:table-column/><table:table-column table:visibility="collapse"/><table:table-column table:number-columns-repeated="2"/>' +
        "<table:table-row><table:table-cell><text:p>Name</text:p></table:table-cell><table:table-cell><text:p>Salary</text:p></table:table-cell><table:table-cell><text:p>Team</text:p></table:table-cell></table:table-row>" +
        "<table:table-row><table:table-cell><text:p>Ada</text:p></table:table-cell><table:table-cell><text:p>900</text:p></table:table-cell><table:table-cell><text:p>North</text:p></table:table-cell></table:table-row>" +
        '<table:table-row table:visibility="collapse"><table:table-cell><text:p>Draft</text:p></table:table-cell></table:table-row>' +
        '<table:table-row table:visibility="filter"><table:table-cell><text:p>Bob</text:p></table:table-cell><table:table-cell><text:p>800</text:p></table:table-cell><table:table-cell><text:p>South</text:p></table:table-cell></table:table-row>' +
        "<table:table-row><table:table-cell><text:p>Cy</text:p></table:table-cell><table:table-cell><text:p>700</text:p></table:table-cell><table:table-cell><text:p>East</text:p></table:table-cell></table:table-row>" +
        "</table:table></office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    const sheet = result.sheets[0]!;
    expect(sheet.rows).toEqual([
      ["Name", "Team"],
      ["Ada", "North"],
      ["Cy", "East"],
    ]);
    // Labels keep Calc's addresses: Team stays in column C, Cy in row 5.
    expect(sheet.columnIndexes?.slice(0, 2)).toEqual([0, 2]);
    expect(sheet.rowIndexes).toEqual([0, 1, 4]);
  });

  it("keeps ODS column addresses after a hidden run wider than 1,024 columns", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document><table:table><table:table-column table:number-columns-repeated="1025" table:visibility="collapse"/><table:table-column/><table:table-row><table:table-cell table:number-columns-repeated="1025"/><table:table-cell office:string-value="In stock"/></table:table-row></table:table></office:document>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([["In stock"]]);
    expect(result.sheets[0]!.columnIndexes?.[0]).toBe(1025);
  });

  it.each([
    {
      name: "a populated hidden run",
      count: 1025,
      cells:
        '<table:table-cell table:number-columns-repeated="1025" office:string-value="Hidden"/>',
    },
    {
      name: "an oversized hidden cell",
      count: 1101,
      cells: `<table:table-cell table:number-columns-repeated="1100"/><table:table-cell office:string-value="${"x".repeat(10001)}"/>`,
    },
  ])("excludes $name from ODS preview limits", async ({ count, cells }) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document><table:table><table:table-column table:number-columns-repeated="${count}" table:visibility="collapse"/><table:table-row>${cells}<table:table-cell office:string-value="Visible"/></table:table-row></table:table></office:document>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ rows: [["Visible"]], truncated: false });
  });

  it.each([
    {
      name: "column declarations",
      columns: `<table:table-column table:number-columns-repeated="${Number.MAX_SAFE_INTEGER}" table:visibility="collapse"/><table:table-column/>`,
      cells: "",
    },
    {
      name: "row cells",
      columns: "",
      cells: `<table:table-cell table:number-columns-repeated="${Number.MAX_SAFE_INTEGER}"/>`,
    },
  ])("rejects overflowing ODS $name", async ({ columns, cells }) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document><table:table>${columns}<table:table-row>${cells}<table:table-cell office:string-value="Visible"/></table:table-row></table:table></office:document>`,
    );
    await expect(openDocument(archive, "ods")).rejects.toMatchObject({
      code: "repeated-content-invalid",
    });
  });

  it("keeps an ODS cell blank when its number format hides the value", async () => {
    // Calc writes an empty display paragraph for a cell formatted to show nothing, such as ";;;".
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Values"><table:table-row><table:table-cell office:value-type="float" office:value="12345"><text:p/></table:table-cell><table:table-cell office:value-type="float" office:value="7"><text:p>7</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([["", "7"]]);
  });

  it("keeps ODS ruby readings apart from their cell text", async () => {
    const cells = [
      "<text:p><text:ruby><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby>の話</text:p>",
      "<text:p><text:ruby><text:ruby-base>東京</text:ruby-base><text:ruby-text> </text:ruby-text></text:ruby></text:p>",
    ].map((paragraph) => `<table:table-cell>${paragraph}</table:table-cell>`);
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="Words"><table:table-row>${cells.join("")}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows[0]).toEqual(["漢字(かんじ)の話", "東京"]);
  });

  it("reports zero columns for an empty ODS sheet", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet>' +
        '<table:table table:name="Empty"><table:table-row table:number-rows-repeated="1048576"><table:table-cell table:number-columns-repeated="1024"/></table:table-row></table:table>' +
        '<table:table table:name="Data"><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell><text:p>B</text:p></table:table-cell><table:table-cell><text:p>C</text:p></table:table-cell></table:table-row></table:table>' +
        '<table:table table:name="Late"><table:table-row table:number-rows-repeated="500"><table:table-cell/></table:table-row><table:table-row><table:table-cell><text:p>Z</text:p></table:table-cell></table:table-row></table:table>' +
        "</office:spreadsheet></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ rowCount: 0, columns: 0 });
    expect(result.sheets[1]).toMatchObject({ rowCount: 1, columns: 3 });
    expect(result.sheets[2]).toMatchObject({ rowCount: 500, columns: 1, truncated: true });
  });

  it("names a blank ODS sheet by its number and reports values past the column limit", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document><table:table table:name="   "><table:table-row><table:table-cell table:number-columns-repeated="50"/><table:table-cell><text:p>Late</text:p></table:table-cell></table:table-row></table:table></office:document>',
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ name: undefined, rowCount: 0, truncated: true });
  });

  it.each(['table:number-columns-repeated="0"', 'text:c=""', 'text:c="-1"'])(
    "rejects an ODS cell with the invalid repetition %s",
    async (invalid) => {
      const cell = invalid.startsWith("text:")
        ? `<table:table-cell><text:p>A<text:s ${invalid}/>B</text:p></table:table-cell>`
        : `<table:table-cell ${invalid}><text:p>A</text:p></table:table-cell>`;
      const archive = new JSZip().file(
        "content.xml",
        `<office:document><table:table><table:table-row>${cell}</table:table-row></table:table></office:document>`,
      );
      await expect(openDocument(archive, "ods")).rejects.toMatchObject({
        code: "repeated-content-invalid",
      });
    },
  );

  it("reads an ODS time cell that has no display paragraph", async () => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet><table:table table:name="Values"><table:table-row><table:table-cell office:value-type="time" office:time-value="PT03H30M00S"></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]!.rows).toEqual([["PT03H30M00S"]]);
  });

  it.each([1, 500])("ignores styled ODS filler after %s populated rows", async (count) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document><table:table><table:table-row table:number-rows-repeated="${count}"><table:table-cell><text:p>North</text:p></table:table-cell><table:table-cell table:number-columns-repeated="1024"/></table:table-row><table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="1024"/></table:table-row></table:table></office:document>`,
    );
    const result = await openDocument(archive, "ods");
    if (result.type !== "ods") throw new Error("Expected workbook");
    expect(result.sheets[0]).toMatchObject({ rowCount: count, columns: 1, truncated: false });
    expect(result.sheets[0]!.rows).toEqual(Array.from({ length: count }, () => ["North"]));
  });

  it.each([2, 999999])(
    "preserves internal ODS gaps of %s rows and reports real overflow",
    async (gap) => {
      const archive = new JSZip().file(
        "content.xml",
        `<office:document><table:table><table:table-row><table:table-cell><text:p>First</text:p></table:table-cell></table:table-row><table:table-row table:number-rows-repeated="${gap}"><table:table-cell/></table:table-row><table:table-row><table:table-cell table:number-columns-repeated="2"/><table:table-cell><text:p>Last</text:p></table:table-cell></table:table-row></table:table></office:document>`,
      );
      const result = await openDocument(archive, "ods");
      if (result.type !== "ods") throw new Error("Expected workbook");
      expect(result.sheets[0]).toMatchObject({
        rowCount: Math.min(gap + 2, 500),
        columns: gap === 2 ? 3 : 1,
        truncated: gap !== 2,
      });
      expect(result.sheets[0]!.rows[1]).toEqual([]);
      if (gap === 2) expect(result.sheets[0]!.rows[3]).toEqual(["", "", "Last"]);
    },
  );

  const approved = "<text:p>Approved <text:span>now</text:span></text:p>";
  const approvedRow = `<tr>${"<td><p>Approved <span>now</span></p></td>".repeat(2)}</tr>`;
  it.each([
    [
      "expands",
      `<table:table-row>${`<table:table-cell>${approved}</table:table-cell>`.repeat(2)}</table:table-row><table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-repeated="2">${approved}</table:table-cell></table:table-row>`,
      approvedRow.repeat(3),
    ],
    [
      "bounds",
      '<table:table-row table:number-rows-repeated="999999999"><table:table-cell table:number-columns-repeated="999999999"><text:p>x</text:p></table:table-cell></table:table-row>',
      `<tr>${"<td><p>x</p></td>".repeat(50)}</tr>`.repeat(500),
    ],
  ])("%s repeated ODT table rows and cells", async (_, rows, html) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><table:table><table:table-column table:number-columns-repeated="2"/>${rows}</table:table></office:text></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(`<table>${html}</table>`);
  });

  it("preserves ODT table colspan and rowspan on merged cells", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><table:table><table:table-column table:number-columns-repeated="3"/>' +
        '<table:table-row><table:table-cell table:number-columns-spanned="2"><text:p>Quarter</text:p></table:table-cell><table:covered-table-cell/><table:table-cell><text:p>Lead</text:p></table:table-cell></table:table-row>' +
        '<table:table-row><table:table-cell table:number-rows-spanned="2"><text:p>North</text:p></table:table-cell><table:table-cell><text:p>Q1</text:p></table:table-cell><table:table-cell><text:p>Lead A</text:p></table:table-cell></table:table-row>' +
        "<table:table-row><table:covered-table-cell><text:p>Hidden</text:p></table:covered-table-cell><table:table-cell><text:p>Q2</text:p></table:table-cell><table:table-cell><text:p>Lead B</text:p></table:table-cell></table:table-row>" +
        '<table:table-row><table:table-cell table:number-columns-spanned="9999" table:number-rows-spanned="0"><text:p>Total</text:p></table:table-cell><table:table-cell table:number-columns-spanned="Infinity" table:number-rows-spanned="50.5"/></table:table-row>' +
        '<table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-spanned="2" table:number-rows-spanned="2"><table:table><table:table-row><table:table-cell table:number-rows-spanned="2"/></table:table-row></table:table></table:table-cell><table:table-cell table:number-columns-repeated="2" table:number-columns-spanned="2"/></table:table-row>' +
        "</table:table></office:text></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      `<table><tr><td colspan="2"><p>Quarter</p></td><td><p>Lead</p></td></tr><tr><td rowspan="2"><p>North</p></td><td><p>Q1</p></td><td><p>Lead A</p></td></tr><tr><td><p>Q2</p></td><td><p>Lead B</p></td></tr><tr><td colspan="50"><p>Total</p></td><td></td></tr>${'<tr><td colspan="2"><table><tr><td rowspan="2"></td></tr></table></td><td></td><td></td></tr>'.repeat(2)}</table>`,
    );
  });

  // LibreOffice writes every index as the templates it was built from, then the built index.
  const indexes = [
    "table-of-content",
    "illustration-index",
    "table-index",
    "object-index",
    "user-index",
    "alphabetical-index",
    "bibliography",
  ].map(
    (name) =>
      `<text:${name}><text:${name}-source><text:index-title-template>Index</text:index-title-template><text:${name}-entry-template><text:index-entry-text/><text:index-entry-span>: </text:index-entry-span><text:index-entry-page-number/></text:${name}-entry-template></text:${name}-source><text:index-body><text:index-title><text:p>Index</text:p></text:index-title><text:p>Field notes: 1</text:p></text:index-body></text:${name}>`,
  );

  const odfNamespaces =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
  const odfStyle = (family: string, name: string, properties: string, parent = "") =>
    `<style:style style:family="${family}" style:name="${name}"${parent && ` style:parent-style-name="${parent}"`}><style:text-properties ${properties}/></style:style>`;
  const odtHtml = async (body: string, automatic = "", named?: string) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${odfNamespaces}><office:automatic-styles>${automatic}</office:automatic-styles><office:body><office:text>${body}</office:text></office:body></office:document-content>`,
    );
    if (named !== undefined) archive.file("styles.xml", named);
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    return result.pages[0]!.html;
  };
  const span = (style: string, inner: string) =>
    `<text:span text:style-name="${style}">${inner}</text:span>`;
  const characterStyles = [
    odfStyle("text", "B", 'fo:font-weight="bold"'),
    odfStyle("text", "Regular", 'fo:font-weight="normal" fo:font-style="normal"'),
    odfStyle("text", "I", 'fo:font-style="italic"'),
    odfStyle(
      "text",
      "Lines",
      'style:text-underline-style="solid" style:text-line-through-style="solid"',
    ),
    odfStyle("text", "NoLine", 'style:text-underline-style="none"'),
    odfStyle("text", "Up", 'style:text-position="33% 80%"'),
    odfStyle("text", "Down", 'style:text-position="sub 58%"'),
    odfStyle("text", "Base", 'style:text-position="0% 100%"'),
    odfStyle("paragraph", "Line", 'style:text-underline-style="solid"'),
    odfStyle("paragraph", "Light", 'fo:font-weight="400"'),
    odfStyle("paragraph", "Loop", 'fo:font-style="italic"', "Loop"),
  ].join("");

  it.each([
    [
      "bold and italic, and a span that turns them off",
      `<text:p>${span("B", `Bold ${span("I", "both")}${span("Regular", "plain")}`)}</text:p>`,
      "<p><span><strong>Bold </strong><span><strong><em>both</em></strong></span><span>plain</span></span></p>",
    ],
    [
      "underline and strikethrough, also on spaces and until a span turns them off",
      `<text:p>${span("Lines", `a<text:s/>${span("NoLine", "b")}`)}</text:p>`,
      "<p><span><u><s>a</s></u><u><s><span data-odf-whitespace> </span></s></u><span><s>b</s></span></span></p>",
    ],
    [
      "raised and lowered text, and the baseline inside it",
      `<text:p>x${span("Up", `2${span("Base", "y")}`)}${span("Down", "3")}</text:p>`,
      "<p>x<span><sup>2</sup><span>y</span></span><span><sub>3</sub></span></p>",
    ],
    [
      "marks of a paragraph style, but not on a text box anchored in the paragraph",
      `<text:p text:style-name="Line">Line<draw:frame><draw:text-box><text:p>Box</text:p></draw:text-box></draw:frame></text:p>`,
      "<p><u>Line</u><p>Box</p></p>",
    ],
    [
      "a heading's own weight, without making a bold one heavier",
      `<text:h text:style-name="Line">${span("B", "Title")}</text:h><text:h text:style-name="Light">Thin</text:h>`,
      "<h2><span><u>Title</u></span></h2><h2><span data-odf-normal-weight>Thin</span></h2>",
    ],
    [
      "text whose style is its own parent or does not exist",
      `<text:p text:style-name="Loop">Loop</text:p><text:p text:style-name="Gone">Gone</text:p>`,
      "<p><em>Loop</em></p><p>Gone</p>",
    ],
  ])("keeps ODT %s", async (_name, body, html) => {
    expect(await odtHtml(body, characterStyles)).toBe(html);
  });

  it("reads ODT styles that inherit from styles.xml, and opens without that part when it is broken", async () => {
    const body = `<text:p text:style-name="Title">Named</text:p><text:p text:style-name="P1">Both</text:p>`;
    const automatic = odfStyle("paragraph", "P1", 'fo:font-style="italic"', "Title");
    const named = `<office:document-styles ${odfNamespaces}><office:styles>${odfStyle("paragraph", "Title", 'fo:font-weight="bold"')}</office:styles></office:document-styles>`;
    expect(await odtHtml(body, automatic, named)).toBe(
      "<p><strong>Named</strong></p><p><strong><em>Both</em></strong></p>",
    );
    expect(await odtHtml(body, automatic, named.slice(0, -20))).toBe(
      "<p>Named</p><p><em>Both</em></p>",
    );
  });

  it("stops following an ODT style's parents after a bounded number", async () => {
    const chain = Array.from({ length: 200 }, (_, i) =>
      odfStyle("paragraph", `S${i}`, i === 199 ? 'fo:font-style="italic"' : "", `S${i + 1}`),
    ).join("");
    const named = `<office:document-styles ${odfNamespaces}><office:styles>${chain}</office:styles></office:document-styles>`;
    const paragraph = (style: string) => `<text:p text:style-name="${style}">x</text:p>`;
    expect(await odtHtml(paragraph("S0") + paragraph("S190"), "", named)).toBe(
      "<p>x</p><p><em>x</em></p>",
    );
  });

  it("shows the checkboxes of an ODT task list, also on nested and separately ticked items", async () => {
    const listStyle = (name: string, ...bullets: string[]) =>
      `<text:list-style style:name="${name}">${bullets.map((bullet, index) => `<text:list-level-style-bullet text:level="${index + 1}" text:bullet-char="${bullet}"/>`).join("")}</text:list-style>`;
    const item = (inner: string, style = "") =>
      `<text:list-item${style && ` text:style-override="${style}"`}>${inner}</text:list-item>`;
    const html = await odtHtml(
      `<text:list text:style-name="Tasks">${item(`<text:p>Open</text:p><text:list>${item("<text:p>Dropped</text:p>")}</text:list>`)}${item("<text:p>Ticked</text:p>", "Done")}${item("<text:p>Bullet</text:p>", "Plain")}${item(`<text:list>${item("<text:p>Only nested</text:p>")}</text:list>`)}</text:list>`,
      listStyle("Tasks", "☐", "☒") + listStyle("Done", "☑") + listStyle("Plain", "•"),
    );
    expect(html).toBe(
      '<ul><li data-odf-bullet="☐"><p>Open</p><ul><li data-odf-bullet="☒"><p>Dropped</p></li></ul></li>' +
        '<li data-odf-bullet="☑"><p>Ticked</p></li><li><p>Bullet</p></li>' +
        '<ul><li data-odf-bullet="☒"><p>Only nested</p></li></ul></ul>',
    );
  });

  it("maps ODT heading outline levels to HTML heading tags", async () => {
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:h text:outline-level="1">1</text:h><text:h text:outline-level="2">2</text:h><text:h text:outline-level="3">3</text:h><text:h text:outline-level="6">6</text:h><text:h text:outline-level="10">10</text:h><text:h text:outline-level="0">0</text:h><text:h text:outline-level="1.5">1.5</text:h><text:h text:outline-level="abc">abc</text:h><text:h>none</text:h></office:text></office:body></office:document-content>';
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<h1>1</h1><h2>2</h2><h3>3</h3><h6>6</h6><h6>10</h6><h2>0</h2><h2>1.5</h2><h2>abc</h2><h2>none</h2>",
    );
  });

  it("maps ODT numbered list styles to ordered lists and preserves nested levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const content =
      `<office:document-content ${ns}>` +
      '<office:automatic-styles><text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-format="1"/><text:list-level-style-bullet text:level="2"/></text:list-style><text:list-style style:name="L2"><text:list-level-style-bullet text:level="1"/></text:list-style><text:list-style style:name="L3"><text:list-level-style-number text:level="1" style:num-format=""/><text:list-level-style-number text:level="2"/></text:list-style><text:list-style><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style></office:automatic-styles>' +
      '<office:body><office:text><text:list text:style-name="L1"><text:list-item><text:p>One</text:p><text:list><text:list-item><text:p>Sub</text:p></text:list-item></text:list></text:list-item><text:list-item><text:p><draw:frame><draw:text-box><text:list text:style-name="L1"><text:list-item><text:p>Boxed</text:p></text:list-item></text:list></draw:text-box></draw:frame></text:p></text:list-item></text:list><text:list text:style-name="L2"><text:list-item><text:p>Bullet</text:p></text:list-item></text:list><text:list text:style-name="M1"><text:list-item><text:p>Header style</text:p></text:list-item></text:list><text:list text:style-name="Numbering_20_123"><text:list-item><text:p>First</text:p><text:list><text:list-item><text:p>Nested</text:p></text:list-item></text:list></text:list-item></text:list><text:list text:style-name="Numbering_20_123"><text:list-header><text:list><text:list-item><text:p>Under header</text:p></text:list-item></text:list></text:list-header></text:list><text:list text:style-name="L3"><text:list-item><text:p>No number</text:p><text:list><text:list-item><text:p>No format</text:p></text:list-item></text:list></text:list-item></text:list><text:list><text:list-item><text:p>Plain</text:p></text:list-item></text:list></office:text></office:body></office:document-content>';
    const styles = `<office:document-styles ${ns}><office:styles><text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style><text:list-style style:name="Numbering_20_123"><text:list-level-style-number text:level="1" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="1"/></text:list-style></office:styles><office:automatic-styles><text:list-style style:name="M1"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style></office:automatic-styles></office:document-styles>`;
    const html = async (styles: string) => {
      const result = await openDocument(
        new JSZip().file("content.xml", content).file("styles.xml", styles),
        "odt",
      );
      if (result.type !== "document") throw new Error("Expected document");
      return result.pages[0]!.html;
    };
    expect(await html(styles)).toBe(
      "<ol><li><p>One</p><ul><li><p>Sub</p></li></ul></li><li><p><ol><li><p>Boxed</p></li></ol></p></li></ol><ul><li><p>Bullet</p></li></ul><ul><li><p>Header style</p></li></ul><ol><li><p>First</p><ol><li><p>Nested</p></li></ol></li></ol><ol><ol><li><p>Under header</p></li></ol></ol><ul data-odf-unmarked><li><p>No number</p><ul><li><p>No format</p></li></ul></li></ul><ul><li><p>Plain</p></li></ul>",
    );
    expect(await html("<office:document-styles>")).toBe(
      "<ol><li><p>One</p><ul><li><p>Sub</p></li></ul></li><li><p><ol><li><p>Boxed</p></li></ol></p></li></ol><ul><li><p>Bullet</p></li></ul><ul><li><p>Header style</p></li></ul><ul><li><p>First</p><ul><li><p>Nested</p></li></ul></li></ul><ul><ul><li><p>Under header</p></li></ul></ul><ul data-odf-unmarked><li><p>No number</p><ul><li><p>No format</p></li></ul></li></ul><ul><li><p>Plain</p></li></ul>",
    );
  });

  it.each([
    { styleStart: "5", itemStart: undefined, expected: '<ol start="5"><li>' },
    { styleStart: "0", itemStart: "4", expected: '<ol start="0"><li value="4">' },
    { styleStart: "3", itemStart: undefined, format: "I", expected: '<ol start="3" type="I"><li>' },
    { styleStart: "1", itemStart: undefined, format: "a", expected: '<ol start="1" type="a"><li>' },
    { styleStart: "7", itemStart: "1.5", expected: '<ol start="7"><li>' },
  ])(
    "keeps ODT list numbers for style start $styleStart and item start $itemStart",
    async ({ styleStart, itemStart, format = "1", expected }) => {
      const item = itemStart === undefined ? "" : ` text:start-value="${itemStart}"`;
      const content =
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
        `<office:automatic-styles><text:list-style style:name="Steps"><text:list-level-style-number text:level="1" style:num-format="${format}" text:start-value="${styleStart}"/></text:list-style></office:automatic-styles>` +
        `<office:body><office:text><text:list text:style-name="Steps"><text:list-item${item}><text:p>Review</text:p></text:list-item><text:list-item><text:p>Send</text:p></text:list-item></text:list></office:text></office:body></office:document-content>`;
      const result = await openDocument(new JSZip().file("content.xml", content), "odt");
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(`${expected}<p>Review</p></li><li><p>Send</p></li></ol>`);
    },
  );

  it.each([
    { continued: 'text:continue-numbering="true"', expected: '<ol start="3">' },
    { continued: 'text:continue-list="list1"', expected: '<ol start="3">' },
    { continued: "", expected: "<ol>" },
  ])(
    "numbers a continued ODT list after the paragraph that splits it ($continued)",
    async ({ continued, expected }) => {
      // LibreOffice splits a numbered list around a plain paragraph and marks the second part as continued.
      const list = (id: string, items: string[], attrs = "") =>
        `<text:list xml:id="${id}" ${attrs} text:style-name="Steps">${items.map((item) => `<text:list-item><text:p>${item}</text:p></text:list-item>`).join("")}</text:list>`;
      const content =
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:xml="http://www.w3.org/XML/1998/namespace">' +
        '<office:automatic-styles><text:list-style style:name="Steps"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style></office:automatic-styles>' +
        `<office:body><office:text>${list("list1", ["Review", "Send"])}<text:p>Wait for a reply.</text:p>${list("list2", ["Merge", "Deploy"], continued)}</office:text></office:body></office:document-content>`;
      const result = await openDocument(new JSZip().file("content.xml", content), "odt");
      if (result.type !== "document") throw new Error("Expected document");
      expect(result.pages[0]!.html).toBe(
        `<ol><li><p>Review</p></li><li><p>Send</p></li></ol><p>Wait for a reply.</p>${expected}<li><p>Merge</p></li><li><p>Deploy</p></li></ol>`,
      );
    },
  );

  it("continues ODT numbering past markerless nested lists", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const style =
      '<text:list-style style:name="Numbered"><text:list-level-style-number text:level="1" text:start-value="2" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="a"/></text:list-style>';
    const nested =
      "<text:list><text:list-item><text:p>Subitem</text:p></text:list-item></text:list>";
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>${style}</office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Numbered">
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Three</text:p></text:list-item>
          <text:list-item>${nested}</text:list-item>
          <text:list-item><text:p>Four</text:p></text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-numbering="true" xml:id="second">
          <text:list-item text:start-value="19">${nested}</text:list-item>
          <text:list-item><text:p>Five</text:p></text:list-item>
        </text:list>
        <text:list text:style-name="Numbered" text:continue-list="second">
          <text:list-item><text:p>Six</text:p></text:list-item>
          <text:list-item text:start-value="7"><text:p>Seven</text:p>${nested}</text:list-item>
        </text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    const sublist = '<ol type="a"><li><p>Subitem</p></li></ol>';
    expect(result.pages[0]!.html).toBe(
      `<ol start="3">${sublist}<li><p>Three</p></li>${sublist}<li><p>Four</p></li></ol>` +
        `<ol start="5">${sublist}<li><p>Five</p></li></ol>` +
        `<ol start="6"><li><p>Six</p></li><li value="7"><p>Seven</p>${sublist}</li></ol>`,
    );
  });

  it("hides markers on an ODT list level whose number format is empty, but not on its sub-levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:automatic-styles>
        <text:list-style style:name="Steps">
          <text:list-level-style-number text:level="1" style:num-format=""/>
          <text:list-level-style-number text:level="2" style:num-format="a"/>
        </text:list-style>
      </office:automatic-styles><office:body><office:text>
        <text:list text:style-name="Steps"><text:list-item><text:p>Note</text:p>
          <text:list><text:list-item><text:p>Letter</text:p></text:list-item></text:list>
        </text:list-item></text:list>
      </office:text></office:body></office:document-content>`.replaceAll(/>\s+</g, "><"),
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      '<ul data-odf-unmarked><li><p>Note</p><ol type="a"><li><p>Letter</p></li></ol></li></ul>',
    );
  });

  it("keeps the prefix and suffix of ODT list numbers, as in 1) and (i)", async () => {
    // LibreOffice saves a Word list numbered "1)" or "(i)" with the brackets as the level's prefix and suffix.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><text:list-style style:name="L1"><text:list-level-style-number text:level="1" style:num-suffix=")" style:num-format="1"/></text:list-style><text:list-style style:name="L2"><text:list-level-style-number text:level="1" style:num-prefix="(" style:num-suffix=")" style:num-format="i"/></text:list-style><text:list-style style:name="L3"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="a"/></text:list-style></office:automatic-styles><office:body><office:text><text:list text:style-name="L1"><text:list-item><text:p>One</text:p></text:list-item></text:list><text:list text:style-name="L2"><text:list-item><text:p>Two</text:p></text:list-item></text:list><text:list text:style-name="L3"><text:list-item><text:p>Three</text:p></text:list-item></text:list></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    // The browser's own markers always end in "."; a level that ends in "." keeps them.
    expect(result.pages[0]!.html).toBe(
      '<ol><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="1"><p>One</p></li></ol><ol type="i"><li data-odf-prefix="(" data-odf-suffix=")" data-odf-format="i"><p>Two</p></li></ol><ol type="a"><li><p>Three</p></li></ol>',
    );
  });

  it("counts ODT footnote marks against the preview size limit", async () => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Lead<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>${'"'.repeat(1_450_000)}</text:note-citation><text:note-body><text:p>Body</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>`,
    );
    await expect(openDocument(archive, "odt")).rejects.toMatchObject({
      code: "rendered-too-large",
    });
  });

  it("keeps ODT footnote citations inline on styled paragraphs", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="P1" style:family="paragraph"><style:text-properties fo:font-weight="normal" fo:font-style="normal"/></style:style></office:automatic-styles><office:body><office:text><text:p>Body<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p text:style-name="P1">Note</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Body<sup>1</sup></p><hr><p><sup>1</sup>Note</p>");
  });

  it("keeps ODT ruby readings apart from their base text", async () => {
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>' +
      '<text:p>Read <text:ruby text:style-name="Ru1"><text:ruby-base>漢字</text:ruby-base><text:ruby-text>かんじ</text:ruby-text></text:ruby> here.</text:p>' +
      "</office:text></office:body></office:document-content>";
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Read <ruby>漢字<rt>かんじ</rt></ruby> here.</p>");
  });

  it("omits hidden ODT sections", async () => {
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Visible intro.</text:p><text:section text:style-name="Sect1" text:name="Internal" text:display="none"><text:p>Internal margin 42%.</text:p></text:section><text:section text:name="Shown" text:display="true"><text:p>Shown section.</text:p></text:section><text:p>Visible end.</text:p></office:text></office:body></office:document-content>';
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Visible intro.</p><p>Shown section.</p><p>Visible end.</p>",
    );
  });

  it("omits ODT text hidden by character styles", async () => {
    const xml = [
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">',
      '<office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style>',
      '<style:style style:name="T2" style:family="text" style:parent-style-name="Retired"/>',
      '<style:style style:name="Base" style:family="text"><style:text-properties text:display="none"/></style:style>',
      '<style:style style:name="Derived" style:family="text" style:parent-style-name="Base"/></office:automatic-styles>',
      "<office:body><office:text>",
      '<text:p>Use <text:span text:style-name="T1">the obsolete west or<text:line-break/></text:span> the north entrance.</text:p>',
      '<text:p>Wait near the <text:span text:style-name="T2">old blue or </text:span>red marker.</text:p>',
      '<text:p>Shown <text:span text:style-name="Shown">again</text:span>.</text:p>',
      '<text:p>Bring your <text:span text:style-name="Retired">draft or permit</text:span>badge.</text:p>',
      '<text:p>Take <text:span text:style-name="Retired">the old <text:span text:style-name="Shown">the new</text:span><text:span> stairs</text:span></text:span> up.</text:p>',
      '<text:p>Keep <text:span text:style-name="Derived">visible</text:span>.</text:p>',
      "</office:text></office:body></office:document-content>",
    ].join("");
    const styles =
      '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:styles>' +
      '<style:style style:name="Retired" style:family="text"><style:text-properties text:display="none"/></style:style>' +
      '<style:style style:name="Shown" style:family="text" style:parent-style-name="Retired"><style:text-properties text:display="true"/></style:style>' +
      '<style:style style:name="Base" style:family="text"><style:text-properties text:display="true"/></style:style>' +
      "</office:styles></office:document-styles>";
    const result = await openDocument(
      new JSZip().file("content.xml", xml).file("styles.xml", styles),
      "odt",
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Use  the north entrance.</p><p>Wait near the red marker.</p><p>Shown <span>again</span>.</p><p>Bring your badge.</p><p>Take <span>the new</span> up.</p><p>Keep <span>visible</span>.</p>",
    );
  });

  it("omits ODT text hidden by paragraph styles", async () => {
    const xml = [
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">',
      '<office:automatic-styles><style:style style:name="P1" style:family="paragraph"><style:text-properties text:display="none"/></style:style>',
      '<style:style style:name="P2" style:family="paragraph" style:parent-style-name="Retired"/>',
      '<style:style style:name="Shown" style:family="text"><style:text-properties text:display="true"/></style:style></office:automatic-styles>',
      "<office:body><office:text>",
      '<text:p text:style-name="P1">Use the obsolete west entrance.</text:p>',
      '<text:h text:outline-level="2" text:style-name="Retired">Retired section</text:h>',
      '<text:p text:style-name="P2">Draft <text:span text:style-name="Shown">North entrance</text:span> only.</text:p>',
      '<text:p text:style-name="TextOnly">Paragraph ignores text family.</text:p>',
      "<text:p>Keep this.</text:p>",
      "</office:text></office:body></office:document-content>",
    ].join("");
    const styles =
      '<office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:styles>' +
      '<style:style style:name="Retired" style:family="paragraph"><style:text-properties text:display="none"/></style:style>' +
      '<style:style style:name="TextOnly" style:family="text"><style:text-properties text:display="none"/></style:style>' +
      "</office:styles></office:document-styles>";
    const result = await openDocument(
      new JSZip().file("content.xml", xml).file("styles.xml", styles),
      "odt",
    );
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p><span>North entrance</span></p><p>Paragraph ignores text family.</p><p>Keep this.</p>",
    );
  });

  it("respects ODT hidden text and hidden paragraph fields", async () => {
    // Field markup as LibreOffice Writer 24.2 saves it: no text:is-hidden, and the field text only in
    // text:string-value.
    const xml =
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><office:text>' +
      '<text:p>Gate code <text:hidden-text text:condition="ooow:1" text:string-value="4471 (staff only)"/>is posted.</text:p>' +
      '<text:p>Shown field <text:hidden-text text:condition="ooow:0" text:string-value="visible note"/><text:s/>end.</text:p>' +
      '<text:p><text:hidden-paragraph text:condition="ooow:1"/>Internal margin is 42%.</text:p>' +
      '<text:p><text:hidden-paragraph text:condition="ooow:0" text:is-hidden="true"/>Kept paragraph.</text:p>' +
      '<text:p>Outer <draw:frame><draw:text-box><text:p><text:hidden-paragraph text:condition="ooow:1"/>Boxed.</text:p></draw:text-box></draw:frame>stays.</text:p>' +
      "</office:text></office:body></office:document-content>";
    const result = await openDocument(new JSZip().file("content.xml", xml), "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Gate code is posted.</p><p>Shown field visible note<span data-odf-whitespace> </span>end.</p><p>Kept paragraph.</p><p>Outer stays.</p>",
    );
  });

  it("keeps the blank lines of empty ODT paragraphs", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles><office:body><office:text><text:p>Dear team,</text:p><text:p/><text:p><text:soft-page-break/></text:p><text:p><text:bookmark text:name="_GoBack"/></text:p><text:p><text:span text:style-name="T2"/></text:p><text:p><text:span text:style-name="T1">Draft</text:span></text:p><text:p>Thanks</text:p><text:h text:outline-level="1"/></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Dear team,</p><p><br></p><p><br></p><p><br></p><p><br></p><p></p><p>Thanks</p><h1><br></h1>",
    );
  });

  it("keeps the blank line after a line break that ends an ODT paragraph", async () => {
    // Writer lays out a paragraph ending in Shift+Enter with one more, empty line; a <br> that ends a block draws nothing.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style></office:automatic-styles><office:body><office:text><text:p>Title<text:line-break/></text:p><text:p>Mid<text:line-break/>dle</text:p><text:p><text:span text:style-name="T1">Bold<text:line-break/></text:span></text:p><text:p><text:line-break/></text:p><text:p>A<draw:frame><draw:text-box><text:p>B<text:line-break/></text:p></draw:text-box></draw:frame></text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Title<br><br></p><p>Mid<br>dle</p><p><span><strong>Bold</strong><br></span><br></p><p><br><br></p><p>A<p>B<br><br></p></p>",
    );
  });

  it("shows ODT characters in the Symbol font as the symbols, not private-use boxes", async () => {
    // Writer saves Symbol characters as U+F020 to U+F0FF; a style names the font directly or through
    // a font-face declaration, which can be called something other than the family.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"><office:font-face-decls><style:font-face style:name="Symbol1" svg:font-family="Symbol" style:font-charset="x-symbol"/></office:font-face-decls><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties fo:font-family="Symbol" style:font-pitch="variable" style:font-charset="x-symbol"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties style:font-name="Symbol1"/></style:style><style:style style:name="T3" style:family="text"><style:text-properties style:font-name="Wingdings"/></style:style></office:automatic-styles><office:body><office:text><text:p text:style-name="Standard">Angle <text:span text:style-name="T1">\uf061</text:span> = 5<text:span text:style-name="T2">\uf0b1</text:span>2 <text:span text:style-name="T2"><text:span text:style-name="T3">\uf061</text:span>\uf0ae</text:span> \uf061</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p>Angle <span>\u03b1</span> = 5<span>\u00b1</span>2 <span><span>\uf061</span>\u2192</span> \uf061</p>",
    );
  });

  it("leaves ODP objects hidden on screen out of slides", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:drawooo="http://openoffice.org/2010/draw"><office:body><office:presentation><draw:page>' +
        '<draw:custom-shape draw:name="Visible"><text:p>Visible slide text</text:p></draw:custom-shape>' +
        '<draw:custom-shape draw:name="Draft" drawooo:display="none"><text:p>Unshown slide draft</text:p></draw:custom-shape>' +
        '<draw:frame drawooo:display="printer"><draw:text-box><text:p>Printer-only text</text:p></draw:text-box></draw:frame>' +
        '<draw:frame drawooo:display="screen"><draw:text-box><text:p>Screen-only text</text:p></draw:text-box></draw:frame>' +
        "</draw:page></office:presentation></office:body></office:document-content>",
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Visible slide text</p><p>Screen-only text</p>");
  });

  it("shows each ODP slide's number for a slide number field", async () => {
    // Impress saves the field in a slide shape as the placeholder "<number>", not the slide number.
    const field = "<text:page-number>&lt;number&gt;</text:page-number>";
    const page = (name: string, paragraph: string) =>
      `<draw:page draw:name="${name}"><draw:frame><draw:text-box>${paragraph}</draw:text-box></draw:frame></draw:page>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:automatic-styles><style:style style:name="T1" style:family="text"><style:text-properties style:text-position="33% 80%"/></style:style><style:style style:name="T2" style:family="text"><style:text-properties text:display="none"/></style:style></office:automatic-styles><office:body><office:presentation>${page("One", `<text:p>Slide ${field}</text:p>`)}${page("Two", `<text:p>Slide <text:span text:style-name="T1">${field}</text:span><text:span text:style-name="T2">${field}</text:span></text:p>`)}</office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p>Slide 1</p>",
      "<p>Slide <span><sup>2</sup></span></p>",
    ]);
  });

  it("shows each ODP slide's name for a slide name field", async () => {
    // Impress saves the field as the placeholder "<slide-name>" and an unnamed slide as "page2".
    const field = "<loext:page-name>&lt;slide-name&gt;</loext:page-name>";
    const page = (name: string) =>
      `<draw:page draw:name="${name}"><draw:frame><draw:text-box><text:p>Name ${field}</text:p></draw:text-box></draw:frame></draw:page>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0"><office:body><office:presentation>${page("Intro")}${page("page2")}</office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<p>Name Intro</p>",
      "<p>Name Slide 2</p>",
    ]);
  });

  it("keeps counting ODP list numbers across adjacent lists until the shape or cell ends", async () => {
    // LibreOffice saves a numbered list from a PowerPoint deck as two lists; Impress shows 1, 2, 3.
    const numbered = (name: string) =>
      `<text:list-style style:name="${name}"><text:list-level-style-number text:level="1" style:num-suffix="." style:num-format="1"/></text:list-style>`;
    const list = (style: string, ...words: string[]) =>
      `<text:list text:style-name="${style}">${words.map((word) => `<text:list-item><text:p>${word}</text:p></text:list-item>`).join("")}</text:list>`;
    const cell = (content: string) => `<table:table-cell>${content}</table:table-cell>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:automatic-styles>${numbered("L2")}${numbered("L3")}${numbered("L7").replace('text:level="1"', 'text:level="1" text:start-value="7"')}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="Plan"><draw:frame><draw:text-box>${list("L2", "First")}${list("L3", "Second", "Third")}<text:p>Note</text:p>${list("L3", "Fresh")}${list("L3", "Fresh too").replace("<text:list ", '<text:list text:continue-numbering="false" ')}${list("L7", "Seven")}</draw:text-box></draw:frame><draw:custom-shape>${list("L3", "Shape")}</draw:custom-shape><draw:frame><table:table><table:table-row>${cell(list("L2", "A"))}${cell(list("L3", "B"))}</table:table-row></table:table></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]?.html).toBe(
      '<ol><li><p>First</p></li></ol><ol start="2"><li><p>Second</p></li><li><p>Third</p></li></ol><p>Note</p><ol start="4"><li><p>Fresh</p></li></ol><ol><li><p>Fresh too</p></li></ol><ol start="7"><li><p>Seven</p></li></ol><ol><li><p>Shape</p></li></ol><table><tr><td><ol><li><p>A</p></li></ol></td><td><ol><li><p>B</p></li></ol></td></tr></table>',
    );
  });

  it("keeps text formatting from the drawing style of an ODP shape", async () => {
    // Impress's Filled and Outlined drawing styles inherit bold text from its Shapes style.
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles><style:style style:name="Graphic" style:family="graphic"/><style:style style:name="Shapes" style:family="graphic" style:parent-style-name="Graphic"><style:text-properties fo:font-size="18pt" fo:font-weight="bold"/></style:style><style:style style:name="Filled" style:family="graphic" style:parent-style-name="Shapes"><style:graphic-properties draw:fill="gradient"/></style:style><style:style style:name="Filled_20_Blue" style:display-name="Filled Blue" style:family="graphic" style:parent-style-name="Filled"><style:text-properties fo:color="#ffffff"/></style:style></office:styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:automatic-styles><style:style style:name="gr1" style:family="graphic" style:parent-style-name="Filled_20_Blue"><style:graphic-properties fo:min-height="0cm" fo:min-width="0cm"/><style:paragraph-properties style:writing-mode="lr-tb"/></style:style><style:style style:name="gr2" style:family="graphic"><style:text-properties style:text-underline-style="solid" style:text-line-through-style="solid" style:text-position="sub 58%"/></style:style><style:style style:name="P1" style:family="paragraph"><style:text-properties style:text-underline-style="none" style:text-line-through-style="none" style:text-position="0%"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="page1"><draw:custom-shape draw:style-name="gr1" draw:layer="layout"><text:p>Filled blue label</text:p><draw:enhanced-geometry draw:type="rectangle"/></draw:custom-shape><draw:custom-shape draw:style-name="gr2"><text:p>Old price</text:p><text:p text:style-name="P1">New price</text:p></draw:custom-shape></draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe(
      "<p><strong>Filled blue label</strong></p><p><sub><u><s>Old price</s></u></sub></p><p>New price</p>",
    );
  });

  it("keeps bold from the presentation style of an ODP title", async () => {
    // Impress's Sunset template makes titles bold in its title style, after the style's bullet list.
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"';
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles><style:style style:name="Sunset-title" style:family="presentation"><style:graphic-properties draw:fill="none"><text:list-style style:name="Sunset-title"><text:list-level-style-bullet text:level="1" text:bullet-char="●"><style:text-properties fo:font-size="45%"/></text:list-level-style-bullet></text:list-style></style:graphic-properties><style:text-properties fo:font-size="33pt" fo:font-style="normal" fo:font-weight="bold"/></style:style></office:styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:automatic-styles><style:style style:name="pr1" style:family="presentation" style:parent-style-name="Sunset-title"><style:graphic-properties fo:min-height="2.5cm"/></style:style></office:automatic-styles><office:body><office:presentation><draw:page draw:name="page1"><draw:frame presentation:style-name="pr1" draw:layer="layout" presentation:class="title"><draw:text-box><text:p>Quarterly results</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p><strong>Quarterly results</strong></p>");
  });

  it("restarts ODP list numbers when the number format changes in a text box", async () => {
    // Impress shows 1. 2. then a) b) then 1. for these lists, not 1. 2. then c) d).
    const numbered = (name: string, format: string, suffix: string) =>
      `<text:list-style style:name="${name}"><text:list-level-style-number text:level="1" style:num-suffix="${suffix}" style:num-format="${format}"/></text:list-style>`;
    const list = (style: string, ...words: string[]) =>
      `<text:list text:style-name="${style}">${words.map((word) => `<text:list-item><text:p>${word}</text:p></text:list-item>`).join("")}</text:list>`;
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:automatic-styles>${numbered("L2", "1", ".")}${numbered("L3", "a", ")")}${numbered("L4", "1", ".")}</office:automatic-styles><office:body><office:presentation><draw:page draw:name="Plan"><draw:frame><draw:text-box>${list("L2", "One", "Two")}${list("L3", "Alpha", "Beta")}${list("L4", "Three")}</draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]?.html).toBe(
      '<ol><li><p>One</p></li><li><p>Two</p></li></ol><ol type="a"><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Alpha</p></li><li data-odf-prefix="" data-odf-suffix=")" data-odf-format="a"><p>Beta</p></li></ol><ol><li><p>Three</p></li></ol>',
    );
  });

  it("keeps an ODP slide's indented bullets at their own levels", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="Slide"><draw:frame><draw:text-box>
        <text:list>
          <text:list-item><text:soft-page-break/><text:list>
            <text:list-item><text:p>Indented first</text:p></text:list-item>
            <text:list-item><text:list><text:list-item><text:p>Deep</text:p></text:list-item></text:list></text:list-item>
          </text:list></text:list-item>
          <text:list-item><text:p>Top</text:p></text:list-item>
        </text:list>
      </draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>`.replaceAll(
        />\s+</g,
        "><",
      ),
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual([
      "<ul><ul><li><p>Indented first</p></li><ul><li><p>Deep</p></li></ul></ul><li><p>Top</p></li></ul>",
    ]);
  });

  it("leaves a blank ODP slide name to the numbered fallback", async () => {
    const archive = new JSZip().file(
      "content.xml",
      '<office:document><draw:page draw:name="   "><text:p>Intro</text:p></draw:page></office:document>',
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages).toEqual([{ title: undefined, html: "<p>Intro</p>" }]);
  });

  it("leaves out ODP objects on a layer hidden on screen", async () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const frame = (layer: string, words: string) =>
      `<draw:frame draw:layer="${layer}"><draw:text-box><text:p>${words}</text:p></draw:text-box></draw:frame>`;
    const archive = new JSZip()
      .file(
        "styles.xml",
        `<office:document-styles ${ns}><office:styles/><office:master-styles><draw:layer-set><draw:layer draw:name="layout"/><draw:layer draw:name="Draft" draw:display="none"/><draw:layer draw:name="HandoutLayer" draw:display="printer"/></draw:layer-set></office:master-styles></office:document-styles>`,
      )
      .file(
        "content.xml",
        `<office:document-content ${ns}><office:body><office:presentation><draw:page draw:name="page1">${frame("layout", "Visible slide text")}${frame("Draft", "Draft note")}${frame("HandoutLayer", "Printed handout only")}</draw:page></office:presentation></office:body></office:document-content>`,
      );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages.map((page) => page.html)).toEqual(["<p>Visible slide text</p>"]);
  });

  it("leaves Impress slide comments out of the ODP slide", async () => {
    // Impress saves a slide comment as officeooo:annotation and shows it only as a marker.
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:officeooo="http://openoffice.org/2009/office"><office:body><office:presentation><draw:page draw:name="page1"><draw:frame><draw:text-box><text:p>Slide text</text:p></draw:text-box></draw:frame><officeooo:annotation><dc:creator>Alice</dc:creator><dc:date>2026-12-01T10:00:00</dc:date><text:p>Fix this slide</text:p></officeooo:annotation></draw:page></office:presentation></office:body></office:document-content>`,
    );
    const result = await openDocument(archive, "odp");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Slide text</p>");
  });

  it.each(["odt", "odp"] as const)("reads %s text and rejects unsupported XML", async (kind) => {
    const archive = new JSZip().file(
      "content.xml",
      `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body>${kind === "odt" ? `<office:text><text:p>Field<text:s text:c="0"/> notes<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body>\n  <text:p>Sourced on site</text:p></text:note-body></text:note> today<text:note text:id="edn1" text:note-class="endnote"><text:note-citation>i</text:note-citation><text:note-body><text:h>Appendix</text:h></text:note-body></text:note></text:p>${indexes.join("")}</office:text>` : '<draw:page draw:name="Overview"><text:h>Launch plan</text:h><presentation:notes><draw:frame><draw:text-box><text:p>Speaker only</text:p></draw:text-box></draw:frame></presentation:notes></draw:page>'}</office:body></office:document-content>`,
    );
    const result = await openDocument(archive, kind);
    expect(result.type).toBe("document");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toContain(kind === "odt" ? "Field notes" : "Launch plan");
    expect(result.pages[0]!.html).not.toContain("Speaker only");
    if (kind === "odt")
      expect(result.pages[0]!.html).toBe(
        `<p>Field notes<sup>1</sup> today<sup>i</sup></p>${"<p>Index</p><p>Field notes: 1</p>".repeat(indexes.length)}<hr><p><sup>1</sup>Sourced on site</p><p><sup>i</sup></p><h2>Appendix</h2>`,
      );
    for (const source of [
      '<!DOCTYPE x [<!ENTITY external SYSTEM "file:///etc/passwd">]><x>&external;</x>',
      '<html><body><p title="<!--">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="-->">&e;</b></body></html>',
      '<html><body><p title="<![CDATA[">x</p><!DOCTYPE x [<!ENTITY e "boom">]><b title="]]>">&e;</b></body></html>',
      '<!DOC<!DOCTYPE a>TYPE x [<!EN<!DOCTYPE a>TITY e "boom">]><x>&e;</x>',
      '<?test <![CDATA[ ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><pre><![CDATA[x]]></pre></body></html>',
      '<?test <!-- ?><!DOCTYPE html [<!ENTITY e "boom">]><html><body><!-- x --></body></html>',
      "<html><body>" + "<!--".repeat(80_000) + "</body></html>",
      "<html><body>" + "<![CDATA[".repeat(80_000) + "</body></html>",
    ]) {
      archive.file("content.xml", source);
      await expect(openDocument(archive, kind)).rejects.toMatchObject({ code: "xml-invalid" });
    }
  });

  it("leaves the code of an ODT script field out of the preview", async () => {
    // Writer saves Insert > Field > Script with its code inline, and shows only a field mark, not the code.
    const archive = new JSZip().file(
      "content.xml",
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0"><office:body><office:text><text:p>Total <text:script script:language="JavaScript">alert(1)</text:script>end.</text:p><text:p><text:script script:language="JavaScript">alert(2)</text:script></text:p><text:p>Below</text:p></office:text></office:body></office:document-content>',
    );
    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toBe("<p>Total end.</p><p><br></p><p>Below</p>");
  });

  it("keeps OpenDocument image descriptions in image alt text", async () => {
    const archive = new JSZip()
      .file(
        "content.xml",
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:l="http://www.w3.org/1999/xlink" xmlns:s="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0">' +
          '<office:body><office:text><text:p><draw:frame><draw:image l:href="picture.png"/><s:title>Logo</s:title><s:desc>Research &amp; &quot;Design&quot;</s:desc></draw:frame>Visible caption</text:p></office:text></office:body></office:document-content>',
      )
      .file(
        "picture.png",
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
        { base64: true },
      );

    const result = await openDocument(archive, "odt");
    if (result.type !== "document") throw new Error("Expected document");
    expect(result.pages[0]!.html).toMatch(
      /^<p><img src="data:image\/png;base64,[^"]+" alt="Logo Research &amp; &quot;Design&quot;">Visible caption<\/p>$/,
    );
  });
});

describe("unlockOpenDocument", () => {
  const fixture = NodeFS.readFileSync(
    new URL("../../../test/fixtures/file-passwords/locked.odt", import.meta.url),
  );

  it("unlocks the fixture identically with and without crypto.subtle, and rejects wrong passwords", async () => {
    const load = () => JSZip.loadAsync(fixture);
    const native = await load();
    await unlockOpenDocument(native, "open me");
    const expected = await native.file("content.xml")?.async("uint8array");
    expect(expected?.byteLength).toBeGreaterThan(0);

    vi.stubGlobal("crypto", undefined);
    try {
      const fallback = await load();
      await unlockOpenDocument(fallback, "open me");
      expect(await fallback.file("content.xml")?.async("uint8array")).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }

    await expect(unlockOpenDocument(await load(), "wrong")).rejects.toMatchObject({
      code: "password-incorrect",
    });
  });

  it.each([
    ["AES-GCM", "http://www.w3.org/2009/xmlenc11#aes256-gcm", "PBKDF2"],
    [
      "Argon2id",
      "http://www.w3.org/2001/04/xmlenc#aes256-cbc",
      "urn:org:documentfoundation:names:experimental:office:manifest:argon2id",
    ],
  ])("says that %s is unsupported before asking for a password", async (_name, cipher, key) => {
    const archive = new JSZip().file(
      "META-INF/manifest.xml",
      `<m:manifest xmlns:m="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
        <m:file-entry m:full-path="encrypted-package" m:size="1"><m:encryption-data>
          <m:algorithm m:algorithm-name="${cipher}" m:initialisation-vector="AA=="/>
          <m:key-derivation m:key-derivation-name="${key}" m:iteration-count="1" m:salt="AA=="/>
        </m:encryption-data></m:file-entry></m:manifest>`,
    );
    await expect(unlockOpenDocument(archive)).rejects.toMatchObject({
      code: "encryption-unsupported",
    });
  });

  // Each part has its own AES-256 key from 100,000 rounds, as LibreOffice writes them.
  function encryptedParts(
    count: number,
    compress: (data: Uint8Array) => Uint8Array = (data) => NodeZlib.deflateRawSync(data),
  ) {
    const archive = new JSZip();
    const entries = Array.from({ length: count }, (_, index) => {
      const salt = new Uint8Array(16).fill(index);
      const iv = new Uint8Array(16).fill(index + 1);
      const start = NodeCrypto.createHash("sha256").update("open me").digest();
      const key = NodeCrypto.pbkdf2Sync(start, salt, 100_000, 32, "sha1");
      const compressed = compress(new TextEncoder().encode(`part ${index}`));
      const aes = NodeCrypto.createCipheriv("aes-256-cbc", key, iv);
      archive.file(`${index}.bin`, Buffer.concat([aes.update(compressed), aes.final()]));
      const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
      const checksum = NodeCrypto.createHash("sha256")
        .update(compressed.subarray(0, 1024))
        .digest();
      return `<m:file-entry m:full-path="${index}.bin" m:size="${`part ${index}`.length}"><m:encryption-data m:checksum-type="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0#sha256-1k" m:checksum="${base64(checksum)}"><m:algorithm m:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc" m:initialisation-vector="${base64(iv)}"/><m:key-derivation m:key-derivation-name="PBKDF2" m:iteration-count="100000" m:salt="${base64(salt)}"/><m:start-key-generation m:start-key-generation-name="http://www.w3.org/2000/09/xmldsig#sha256"/></m:encryption-data></m:file-entry>`;
    });
    return archive.file(
      "META-INF/manifest.xml",
      `<m:manifest xmlns:m="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">${entries.join("")}</m:manifest>`,
    );
  }

  it("opens a document with many encrypted parts, but only where WebCrypto derives the keys", async () => {
    const archive = encryptedParts(21);
    vi.stubGlobal("crypto", undefined);
    try {
      await expect(unlockOpenDocument(archive, "open me")).rejects.toMatchObject({
        code: "office-decryption-limit",
      });
    } finally {
      vi.unstubAllGlobals();
    }
    await unlockOpenDocument(archive, "open me");
    expect(await archive.file("20.bin")?.async("string")).toBe("part 20");
  });

  it("reports damaged compressed data with a code, not library text", async () => {
    const archive = encryptedParts(1, () => new Uint8Array(40).fill(0xff));
    await expect(unlockOpenDocument(archive, "open me")).rejects.toMatchObject({
      code: "office-invalid",
    });
  });

  it("leaves a document without encryption alone when its manifest is damaged", async () => {
    const archive = new JSZip().file("META-INF/manifest.xml", "<manifest");
    await expect(unlockOpenDocument(archive)).resolves.toBeUndefined();
  });
});

describe("resolveEditorSelectedLineRange", () => {
  it("converts single, multi-line, trailing-column-0, backward, and multi selections", () => {
    expect(resolveEditorSelectedLineRange(undefined, 10)).toBeNull();
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 2, character: 4 }, end: { line: 2, character: 4 } }],
        10,
      ),
    ).toBeNull();
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 0, character: 2 }, end: { line: 0, character: 9 } }],
        10,
      ),
    ).toEqual({ startLine: 1, endLine: 1 });
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 1, character: 0 }, end: { line: 4, character: 0 } }],
        10,
      ),
    ).toEqual({ startLine: 2, endLine: 4 });
    expect(
      resolveEditorSelectedLineRange(
        [{ start: { line: 5, character: 3 }, end: { line: 2, character: 1 } }],
        10,
      ),
    ).toEqual({ startLine: 3, endLine: 6 });
    expect(
      resolveEditorSelectedLineRange(
        [
          { start: { line: 1, character: 0 }, end: { line: 2, character: 5 } },
          { start: { line: 6, character: 1 }, end: { line: 7, character: 0 } },
        ],
        10,
      ),
    ).toEqual({ startLine: 2, endLine: 7 });
  });
});
