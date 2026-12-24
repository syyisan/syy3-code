import { expect, it } from "vite-plus/test";

import { formatHeadlessServeOutput } from "@t3tools/shared/pairingOutput";
import { maskGhosttySnapshot } from "./broadcast";
import type { GhosttyCell, GhosttyRow, GhosttySnapshot } from "./core";

const color = { r: 0, g: 0, b: 0 };

function row(text: string, wrapsToNext = false): GhosttyRow {
  const cells = Array.from(text, (char): GhosttyCell => ({
    text: char === " " ? "" : char,
    wide: 0,
    foreground: color,
    background: color,
    bold: false,
    italic: false,
    invisible: false,
    strikethrough: false,
    overline: false,
    underline: true,
    selected: false,
  }));
  return { cells, text, isWrapContinuation: false, wrapsToNext };
}

function snapshot(rowData: GhosttyRow[], dirty: number[]): GhosttySnapshot {
  return {
    cols: 20,
    rows: rowData.length,
    foreground: color,
    background: color,
    cursor: color,
    cursorX: 0,
    cursorY: 0,
    cursorVisible: false,
    cursorBlinking: false,
    cursorStyle: 0,
    dirtyRows: new Set(dirty),
    rowData,
  };
}

const drawn = (masked: GhosttySnapshot) =>
  masked.rowData.map(({ cells }) =>
    cells.map((cell) => (cell.background.r === 128 ? "#" : cell.text || " ")).join(""),
  );

it("covers private cells and leaves the terminal's own rows alone", () => {
  const source = snapshot([row("ip 192.0.2.7 ok"), row("plain")], [0]);
  const masked = maskGhosttySnapshot(source);
  expect(drawn(masked)).toEqual(["ip ######### ok", "plain"]);
  expect(masked.rowData[0]!.cells[4]).toMatchObject({ text: "", underline: false });
  expect(masked.rowData[1]).toBe(source.rowData[1]);
  // Copying and links read these rows.
  expect(source.rowData[0]!.cells[3]!.text).toBe("1");
});

it("covers a value that wraps, and repaints the row that was already on screen", () => {
  const masked = maskGhosttySnapshot(
    snapshot([row("mail demo@exam", true), row("ple.org done"), row("next")], [1]),
  );
  expect(drawn(masked)).toEqual(["mail #########", "####### done", "next"]);
  expect([...masked.dirtyRows].toSorted()).toEqual([0, 1]);
});

it.each([200, 40])("covers the pairing output of a server in %i columns", (columns) => {
  const output = formatHeadlessServeOutput({
    connectionString: "http://192.0.2.7:3773",
    token: "ABCDEFGH2345",
    pairingUrl: "http://192.0.2.7:3773/pair#token=ABCDEFGH2345",
  });
  const rows = output.split("\n").flatMap((line) => {
    const parts = line.match(new RegExp(`.{1,${columns}}`, "g")) ?? [""];
    return parts.map((part, index) => row(part, index < parts.length - 1));
  });
  // Any part of it can be in view.
  for (let first = 0; first < rows.length; first += 1) {
    const shown = drawn(maskGhosttySnapshot(snapshot(rows.slice(first), [0]))).join("\n");
    expect(shown).not.toMatch(/[▀▄█]/);
    if (first === 0) expect(shown).not.toMatch(/192|ABCD|2345|pairingUrl/);
  }
});
