import { type PrivateRange, privateRanges, qrRanges } from "../../broadcastMask";
import {
  GHOSTTY_CELL_WIDE,
  type GhosttyCell,
  type GhosttyColor,
  type GhosttyRow,
  type GhosttySnapshot,
  type GhosttyTerminalCore,
} from "@t3tools/terminal-ghostty/core";

// Enough for a long signed link, and cheap enough to read again on every frame.
const MAX_WRAPPED_CELLS = 8_192;

type WrappedTextReader = Pick<GhosttyTerminalCore, "wrappedTextBeyondViewport">;

const MASK_COLOR: GhosttyColor = { r: 128, g: 128, b: 128 };

function maskedCell(cell: GhosttyCell): GhosttyCell {
  return {
    ...cell,
    text: "",
    background: MASK_COLOR,
    strikethrough: false,
    overline: false,
    underline: false,
  };
}

/**
 * The snapshot with private text drawn as solid cells. A value can wrap over several rows, and
 * its later rows decide whether the earlier ones hide anything, so rows wrapped together are
 * matched and repainted together. A wrap can also begin above the viewport or end below it, where
 * `core` reads the rest: the visible end of a token says nothing about itself.
 */
export function maskGhosttySnapshot(
  snapshot: GhosttySnapshot,
  core: WrappedTextReader,
): GhosttySnapshot {
  const { rowData } = snapshot;
  const masked = new Map<number, GhosttyCell[]>();
  const dirtyRows = new Set(snapshot.dirtyRows);
  type Origin = { readonly row: number; readonly column: number };
  const cover = (ranges: ReadonlyArray<PrivateRange>, cells: ReadonlyArray<Origin | null>) => {
    for (const { start, end } of ranges) {
      for (const origin of cells.slice(start, end)) {
        if (origin === null) continue;
        const { row, column } = origin;
        const columns = masked.get(row) ?? [...rowData[row]!.cells];
        masked.set(row, columns);
        columns[column] = maskedCell(columns[column]!);
        // A wide glyph's second cell.
        const tail = columns[column + 1];
        if (tail?.wide === GHOSTTY_CELL_WIDE.spacerTail) columns[column + 1] = maskedCell(tail);
      }
    }
  };
  let screen = "";
  const screenCells: Array<Origin | null> = [];
  let first = 0;
  while (first < rowData.length) {
    let last = first;
    while (last + 1 < rowData.length && rowData[last]!.wrapsToNext) last += 1;
    let text = "";
    // The cell each UTF-16 unit of `text` came from.
    const cells: Origin[] = [];
    for (let row = first; row <= last; row += 1) {
      if (snapshot.dirtyRows.has(row)) {
        for (let other = first; other <= last; other += 1) dirtyRows.add(other);
      }
      for (const [column, cell] of rowData[row]!.cells.entries()) {
        if (cell.wide === GHOSTTY_CELL_WIDE.spacerTail) continue;
        const drawn = cell.text || " ";
        text += drawn;
        for (let unit = 0; unit < drawn.length; unit += 1) cells.push({ row, column });
      }
    }
    const beyond = (side: "above" | "below", wraps: boolean) =>
      wraps
        ? core.wrappedTextBeyondViewport(side, snapshot.cols, rowData.length, MAX_WRAPPED_CELLS)
        : null;
    const above = beyond("above", first === 0 && rowData[0]!.isWrapContinuation);
    const below = beyond("below", last === rowData.length - 1 && rowData[last]!.wrapsToNext);
    if (above !== null || below !== null) {
      // Changes to the rows out of view decide about these.
      for (let row = first; row <= last; row += 1) dirtyRows.add(row);
    }
    if (above?.complete === false) {
      cover([{ start: 0, end: cells.length }], cells);
    } else {
      const offset = above?.text.length ?? 0;
      cover(
        privateRanges((above?.text ?? "") + text + (below?.text ?? "")).map((range) => ({
          start: Math.max(0, range.start - offset),
          end: Math.max(0, range.end - offset),
        })),
        cells,
      );
    }
    screen += `${text}\n`;
    for (const cell of cells) screenCells.push(cell);
    screenCells.push(null);
    first = last + 1;
  }
  // A QR code spans lines, and a line that changes can decide about the others.
  const codes = qrRanges(screen);
  if (codes.length > 0) {
    cover(codes, screenCells);
    if (dirtyRows.size > 0) for (const row of masked.keys()) dirtyRows.add(row);
  }
  return {
    ...snapshot,
    rowData: rowData.map((row, index): GhosttyRow => {
      const cells = masked.get(index);
      return cells ? { ...row, cells } : row;
    }),
    dirtyRows,
  };
}
