import { retainTerminalSnapshotHistory } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { BoundedTerminalHistory } from "./Manager.ts";

const CHUNK = 16 * 1024;

describe("BoundedTerminalHistory.tail", () => {
  it.each([
    ["plain output", "line of output\n".repeat(8_000)],
    ["coloured output", "\u001b[31mred\u001b[0m plain\n".repeat(6_000)],
    ["a string longer than several chunks", `\u001b]0;${"t".repeat(CHUNK * 4)}\u0007after\n`],
    ["an unfinished string at the end", `${"a".repeat(CHUNK * 2)}\u001bP${"q".repeat(CHUNK * 3)}`],
    ["multi-byte output", "日本語の出力\n".repeat(12_000)],
  ])("retains what cutting the whole history would: %s", (_name, text) => {
    const full = new BoundedTerminalHistory(100_000, text).value();
    for (const maxBytes of [1, 100, CHUNK - 1, CHUNK, CHUNK * 2 + 5]) {
      // A history that was read whole answers from its cached text instead.
      const { history, prefixState } = new BoundedTerminalHistory(100_000, text).tail(maxBytes);
      expect(history.length).toBeLessThan(full.length);
      expect(retainTerminalSnapshotHistory(history, maxBytes, prefixState)).toEqual(
        retainTerminalSnapshotHistory(full, maxBytes),
      );
    }
  });
});
