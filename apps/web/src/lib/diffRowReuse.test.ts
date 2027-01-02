import { FileModel, RowSource } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

type Rows = ConstructorParameters<typeof RowSource>[0]["additionRows"];

/** A highlight worker's rows: every read decodes the line into a new object. */
function decodedOnRead(lines: ReadonlyArray<string>): Rows {
  const rows: Array<Rows[number]> = [];
  lines.forEach((value, index) =>
    Object.defineProperty(rows, index, {
      enumerable: true,
      get: () => ({
        type: "element",
        tagName: "div",
        properties: {},
        children: [{ type: "text", value }],
      }),
    }),
  );
  return rows;
}

describe("rows of a highlighted file", () => {
  // Replaced rows rewrite the whole file's markup, which freezes Windows while an assistive app reads it.
  it("stay the same objects when an edit session binds the result already on screen", () => {
    const file = { name: "a.ts", contents: "const a = 1;\nconst b = 2;\n" };
    const model = FileModel.startEditSession(file);
    const additionLines = model.lines.slice();
    const additionRows = decodedOnRead(additionLines);
    const source = new RowSource({ deletionRows: [], additionRows, additionLines });
    const onScreen = additionLines.map((_, line) => source.additionRow(model, line));

    const lineIds = model.lineIds();
    source.setHighlightRows({ deletionRows: [], additionRows, additionLines, lineIds });
    additionLines.forEach((_, line) =>
      expect(source.additionRow(model, line)).toBe(onScreen[line]),
    );

    const next = decodedOnRead(additionLines);
    source.setHighlightRows({ deletionRows: [], additionRows: next, additionLines, lineIds });
    expect(source.additionRow(model, 0)).not.toBe(onScreen[0]);
  });
});
