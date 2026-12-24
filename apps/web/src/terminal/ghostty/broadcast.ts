import { privateRanges } from "../../broadcastMask";
import {
  GHOSTTY_CELL_WIDE,
  type GhosttyCell,
  type GhosttyColor,
  type GhosttyRow,
  type GhosttySnapshot,
} from "./core";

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
 * matched and repainted together.
 */
export function maskGhosttySnapshot(snapshot: GhosttySnapshot): GhosttySnapshot {
  const { rowData } = snapshot;
  const masked = new Map<number, GhosttyCell[]>();
  const dirtyRows = new Set(snapshot.dirtyRows);
  let first = 0;
  while (first < rowData.length) {
    let last = first;
    while (last + 1 < rowData.length && rowData[last]!.wrapsToNext) last += 1;
    let text = "";
    // The cell each UTF-16 unit of `text` came from.
    const cells: Array<{ readonly row: number; readonly column: number }> = [];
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
    for (const { start, end } of privateRanges(text)) {
      for (const { row, column } of cells.slice(start, end)) {
        const columns = masked.get(row) ?? [...snapshot.rowData[row]!.cells];
        masked.set(row, columns);
        columns[column] = maskedCell(columns[column]!);
        // A wide glyph's second cell.
        const tail = columns[column + 1];
        if (tail?.wide === GHOSTTY_CELL_WIDE.spacerTail) columns[column + 1] = maskedCell(tail);
      }
    }
    first = last + 1;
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
