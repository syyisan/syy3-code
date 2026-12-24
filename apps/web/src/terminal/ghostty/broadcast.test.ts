import { formatHeadlessServeOutput, formatPairOutput } from "@t3tools/shared/pairingOutput";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { maskGhosttySnapshot } from "./broadcast";
import {
  type GhosttyCell,
  type GhosttyRow,
  type GhosttySnapshot,
  GhosttyTerminalCore,
} from "@t3tools/terminal-ghostty/core";

vi.mock("@t3tools/terminal-ghostty/vendor/ghostty-vt.wasm?url", async () => ({
  default: (await import("@t3tools/terminal-ghostty/vendor/ghostty-vt.wasm?inline")).default,
}));
vi.mock("@t3tools/terminal-ghostty/vendor/ghostty-write-pty.wasm?url&no-inline", async () => ({
  default: (await import("@t3tools/terminal-ghostty/vendor/ghostty-write-pty.wasm?inline")).default,
}));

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
  const masked = maskGhosttySnapshot(source, nothingBeyond);
  expect(drawn(masked)).toEqual(["ip ######### ok", "plain"]);
  expect(masked.rowData[0]!.cells[4]).toMatchObject({ text: "", underline: false });
  expect(masked.rowData[1]).toBe(source.rowData[1]);
  // Copying and links read these rows.
  expect(source.rowData[0]!.cells[3]!.text).toBe("1");
});

it("covers a value that wraps, and repaints the row that was already on screen", () => {
  const masked = maskGhosttySnapshot(
    snapshot([row("mail demo@exam", true), row("ple.org done"), row("next")], [1]),
    nothingBeyond,
  );
  expect(drawn(masked)).toEqual(["mail #########", "####### done", "next"]);
  expect([...masked.dirtyRows].toSorted()).toEqual([0, 1]);
});

const nothingBeyond = {
  wrappedTextBeyondViewport: () => ({ text: "", complete: true }),
};

const colors = {
  foreground: { r: 255, g: 255, b: 255 },
  background: { r: 0, g: 0, b: 0 },
  cursor: { r: 255, g: 255, b: 255 },
};

async function terminal(columns: number, rows: number, output: string) {
  const core = await GhosttyTerminalCore.create(columns, rows, 8, 16, colors, () => {});
  core.write(output.replaceAll("\n", "\r\n"));
  return core;
}

/** Every screen a user can stop at while scrolling through the output, top to bottom. */
function* screens(core: GhosttyTerminalCore) {
  core.scroll(-10_000);
  for (;;) {
    yield drawn(maskGhosttySnapshot(core.snapshot(), core)).join("\n");
    const before = core.scrollbarState()!.offset;
    core.scroll(1);
    if (core.scrollbarState()!.offset === before) return;
  }
}

const TOKEN = "ABCDEFGH2345";
describe.each(["http://192.0.2.7:3773", "http://box.tail1234.ts.net", "https://10.0.0.12:13773"])(
  "pairing output for %s",
  (origin) => {
    const pairingUrl = `${origin}/pair#token=${TOKEN}`;
    const outputs = [
      formatPairOutput({
        serverLabel: "Server",
        origin,
        pairingUrl,
        token: TOKEN,
        expiresAt: DateTime.makeUnsafe("2026-09-13T07:00:00.000Z"),
        notes: [],
      }),
      formatHeadlessServeOutput({ connectionString: origin, token: TOKEN, pairingUrl }),
    ];
    it.each([200, 80, 53, 40, 20])(
      "stays hidden at every scroll position in %i columns",
      async (columns) => {
        for (const output of outputs) {
          for (const rows of [1, 6]) {
            const core = await terminal(columns, rows, output);
            for (const shown of screens(core)) {
              expect(shown).not.toMatch(/[▀▄█]|2345|3DA|DEFG|pairingUrl|192|tail1234/);
            }
            core.dispose();
          }
        }
      },
    );
  },
);

it("finds a value whose shape shows only below the viewport", async () => {
  const core = await terminal(12, 2, "x\nmail demo@example.org\ny\nz");
  const shown = [...screens(core)];
  expect(shown[0]).toMatch(/^x *\nmail #######$/);
  expect(shown.join("\n")).not.toMatch(/demo|ample/);
  core.dispose();
});

it("covers the visible end of a wrap too long to read", async () => {
  const core = await terminal(20, 2, `${"word ".repeat(3_000)}end\nnext`);
  const [end, next] = drawn(maskGhosttySnapshot(core.snapshot(), core));
  expect(end).toMatch(/^#+$/);
  expect(next!.trim()).toBe("next");
  core.dispose();
});

it("leaves an ordinary wrapped line readable, and the selection alone", async () => {
  const core = await terminal(10, 2, "今日は良い天気 plain words here\nnext");
  core.setSelection({ x: 0, y: 1 }, { x: 3, y: 1 });
  expect(drawn(maskGhosttySnapshot(core.snapshot(), core)).join("")).not.toContain("#");
  expect(core.selectionText()).toBe("next");
  expect(core.wrappedTextBeyondViewport("above", 10, 2, 8_192).text).toContain("今日は良い");
  core.dispose();
});
