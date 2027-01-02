import { describe, expect, it } from "vite-plus/test";

import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  TerminalOutputBuffer,
  normalizeTerminalOutput,
  TERMINAL_PALETTES,
  terminalOutputPlainText,
  terminalOutputSpans,
  type TerminalOutputState,
} from "./terminalOutput.ts";

function feed(chunks: ReadonlyArray<string>, maxChars?: number): TerminalOutputState {
  return chunks.reduce(
    (state, chunk) => appendTerminalOutput(state, chunk, maxChars),
    EMPTY_TERMINAL_OUTPUT,
  );
}

const spans = (text: string) => terminalOutputSpans(text, TERMINAL_PALETTES.dark);

describe("TerminalOutputBuffer", () => {
  it.each([
    ["short lines", (i: number) => `line ${i}\n`],
    ["a colour left open across lines", (i: number) => `\u001b[3${i % 8}mline ${i}\n`],
    ["redraws and split escapes", (i: number) => ["10%", "\r\u001b[3", "1m20%", "\r\n"][i % 4]!],
    ["tabs after a redraw", (i: number) => ["starting", "\rdone", "\t!", "\n"][i % 4]!],
    ["lines longer than the tail", (i: number) => (i % 40 === 0 ? "z".repeat(300) : `${i}\n`)],
    ["one oversized write", (i: number) => (i === 100 ? "big\n".repeat(500) : `${i}\n`)],
  ])("matches direct appends through truncation: %s", (_name, chunk) => {
    const buffer = new TerminalOutputBuffer(200);
    let state = EMPTY_TERMINAL_OUTPUT;
    for (let index = 0; index < 500; index += 1) {
      const next = chunk(index);
      buffer.append(next);
      state = appendTerminalOutput(state, next, 200);
      if (index % 31 === 0) expect(buffer.read()).toEqual(state);
    }
    expect(buffer.read()).toEqual(state);
  });
});

describe("appendTerminalOutput", () => {
  it.each([
    ["progress bar", "[1/3]\r[2/3]\r[3/3] done\nnext", "[3/3] done\nnext"],
    ["bar that ends each frame with a return", "10%\r20%\r", "20%"],
    [
      "erased line",
      "installing\r\u001b[Kadded 3 packages\nold\u001b[2K\u001b[1Gnew",
      "added 3 packages\nnew",
    ],
    ["zero-padded erase to the cursor", "FAIL 34 passed\u001b[4G\u001b[01K", "     34 passed"],
    ["stray return", "file.cpp\r|\nnext", "|ile.cpp\nnext"],
    ["trailing backspace", "[....]\b\nnext", "[....]\nnext"],
    ["bar that moves within its line", "[   ] 1/2\u001b[8D=\u001b[4C2\u001b[2G==", "[== ] 2/2"],
    ["right-aligned status", "test\u001b[8Gok\u001b[2Cend", "test   ok  end"],
    ["tabbed status redraw", "lint:   FAIL\r\tPASS\tok", "lint:   PASS    ok"],
    ["spinner cleared at the end", "⠋ working\r\u001b[K", ""],
    ["spinner that backs up", "10%\b\b\b20%\b\b\b30%", "30%"],
    ["CRLF", "one\tfield\r\ntwo\tfield\r\r\n", "one\tfield\ntwo\tfield\n"],
    ["C1 next line and ESC E", "web: FAIL\u0085api: PASS\u001bEdone", "web: FAIL\napi: PASS\ndone"],
    ["normal Unicode and tabs", "全角\t🚀 e\u0301 👍🏽\r\n", "全角\t🚀 e\u0301 👍🏽\n"],
    ["unsupported erase mode", "keep\u001b[99K this", "keep this"],
    ["control-only restart", "red\u001bcplain", "red\u001b[0mplain"],
    [
      "title, link and mode sequences",
      "a\u001b]0;title\u0007b\u001b]8;;http://x\u001b\\c\u001b[?25l\u001b(Bd",
      "abcd",
    ],
    ["title with a return inside", "a\u001b]0;x\ry\u0007b", "ab"],
    ["unterminated title", "ok\u001b]0;title\nafter", "ok\nafter"],
    ["interrupted escape", "a\u001b[1;\u001b[32mb\u001b[0m", "a\u001b[32mb\u001b[0m"],
    ["redraw inside a cut-off escape", "50%\u001b[1\r\u001b]0;zsh\u0007\u001b[K100%\n", "100%\n"],
    [
      "cursor movement between rows, screen clear, and terminal reset",
      "api: starting\nweb: starting\n\u001b[1A\u001b[2Kweb: ready\n" +
        "\u001b[2Jbuild: done\n\u001bcresults saved\n",
      "api: starting\nweb: starting\nweb: ready\nbuild: done\n\u001b[0mresults saved\n",
    ],
    ["OSC with a C1 opener and terminator", "a\u009d0;title\u009cb", "ab"],
    ["C1 erase in a progress row", "working\r\u009b2Kdone", "done"],
    ["multiline image payload", "a\u001bPfirst\nsecond\u001b\\b", "ab"],
    ["unterminated image payload", "a\u001bPfirst\nsecond", "a"],
  ])("shows a %s the same however it is split into chunks", (_name, input, expected) => {
    expect(feed([input]).text).toBe(expected);
    expect(feed([...input]).text).toBe(expected);
    for (let cut = 1; cut < input.length; cut += 1) {
      expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(expected);
    }
  });

  it("keeps the active style, once, when the text that set it is redrawn", () => {
    expect(feed(["\u001b[31mred\nstill\u001b[0m\rplain"]).text).toBe(
      "\u001b[31mred\n\u001b[0mplain",
    );
    expect(feed(Array.from({ length: 50 }, (_, i) => `\r\u001b[32m${i}%`)).text).toBe(
      "\u001b[0;32m49%",
    );
    expect(feed(Array.from({ length: 50 }, () => "\u001b[32m|\u001b[0m\b")).text).toBe(
      "\u001b[0;32m|\u001b[0m",
    );
  });

  it("does not hold a long unfinished escape", () => {
    const state = feed(["a\u001b]1337;File=", "x".repeat(200_000)]);
    expect(state.pending.length).toBeLessThan(10);
    expect(appendTerminalOutput(state, "\u0007b").text).toBe("ab");
    const csi = feed([`a\u001b[${"1".repeat(200_000)}`]);
    expect(csi.text).toBe("a");
    expect(csi.pending.length).toBeLessThan(10);
    expect(appendTerminalOutput(csi, "31mb").text).toBe("ab");
    expect(feed(["a\u001b[" + "1".repeat(70) + "\r\u001b[Kb"]).text).toBe("b");
  });

  it("keeps current style when trimming and drops it when a reset is trimmed away", () => {
    const state = feed(["\u001b[31mred\n\u001b[0mplain".padEnd(100, "x")], 20);
    expect(
      terminalOutputSpans(appendTerminalOutput(state, "\rplain", 20).text, TERMINAL_PALETTES.dark),
    ).toEqual([{ text: "plain" + "x".repeat(15), style: null }]);
    expect(spans(feed(["\u001b[31mred\u001bcplain\nnext"]).text)).toEqual([
      { text: "red", style: { color: TERMINAL_PALETTES.dark[1] } },
      { text: "plain\nnext", style: null },
    ]);
  });

  it("starts a long truncated line at a whole character", () => {
    expect(feed(["first🙂", "last"], 5).text).toBe("last");
    expect(feed(["e\u0301last"], 5).text).toBe("last");
    expect(feed(["🇯🇵last"], 6).text).toBe("last");
  });

  it("keeps a bounded tail that starts on a fresh line and never inside an escape", () => {
    const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index}\n`);
    const state = feed(lines, 1_000);
    expect(state.truncated).toBe(true);
    expect(state.text.length).toBeLessThanOrEqual(1_000);
    expect(state.text).toMatch(/^line \d+\n/u);
    expect(state.text.endsWith("line 1999\n")).toBe(true);
    expect(feed(["abcdefgh\nij\nklmnop"], 8).text).toBe("klmnop");
    expect(feed(["\u001b[31mred\n", "still red\n", "and here"], 10).text).toBe(
      "\u001b[0;31mand here",
    );
    // Restoring the colour can add more characters than the cut removed.
    const cropped = feed(["\u001b[31m!xxxxxxxx"], 8);
    expect(cropped).toMatchObject({ text: "\u001b[0;31mxxxxxxxx", truncated: true });
    expect(appendTerminalOutput(cropped, "\r\u001b[Kok", 8).truncated).toBe(true);
    expect(feed(["\u001b[31mxxxxxxxx"], 8).truncated).toBe(false);
    for (let max = 1; max < 20; max += 1) {
      expect(
        spans(feed(["aaaa\u001b[31mbbbb\u001b[0mcccc"], max).text)
          .map((s) => s.text)
          .join(""),
      ).toMatch(/^a*b*c+$/u);
    }
  });

  it("redraws in the kept line's own style after the tail drops every newline", () => {
    const line = "a".repeat(20);
    expect(feed([`\u001b[31mred\n${line}`, "\rOK"], 20).text).toBe(
      `\u001b[0;31mOK${"a".repeat(18)}`,
    );
    expect(feed([`\u001b[31mred\n\u001b[0m${line}`, "\u001b[2K\r\tOK"], 20).text).toBe(
      "        OK",
    );
  });
});

describe("terminalOutputPlainText", () => {
  it("leaves latin-1 letters in the 8-bit control range alone", () => {
    const series = "0 Bo\u009eena\n1 Anna\n2 c\u009cur\n3 x";
    expect(terminalOutputPlainText(series)).toBe(series);
  });
});

describe("terminalOutputSpans", () => {
  it("dims only the text of a span that has a background", () => {
    const [badge, plain] = spans("\u001b[2;37;44mPASS\u001b[49m x");
    expect(badge?.style).toMatchObject({
      color: expect.stringMatching(/^rgba\(.*,0\.65\)$/u),
      backgroundColor: TERMINAL_PALETTES.dark[4],
    });
    expect(badge?.style).not.toHaveProperty("opacity");
    expect(plain?.style).toMatchObject({ opacity: 0.65 });
  });

  it("reads basic, palette and true colours in both separator forms", () => {
    const styles = (text: string) => spans(text).map((span) => span.style);
    expect(styles("\u001b[1;31ma\u001b[39mb\u001b[mc")).toEqual([
      { color: TERMINAL_PALETTES.dark[1], fontWeight: "600" },
      { fontWeight: "600" },
      null,
    ]);
    expect(styles("\u001b[38;5;196ma\u001b[38;2;1;2;3mb\u001b[38:2::12:34:56mc")).toEqual([
      { color: "rgb(255,0,0)" },
      { color: "rgb(1,2,3)" },
      { color: "rgb(12,34,56)" },
    ]);
  });

  const boldRed = { color: TERMINAL_PALETTES.dark[1], fontWeight: "600" } as const;
  it.each([
    [
      "a curly underline",
      "\u001b[1;31m\u001b[4:3mX",
      { ...boldRed, textDecorationLine: "underline" },
    ],
    ["underline off in colon form", "\u001b[1;31m\u001b[4:0mX", boldRed],
    ["a true-colour underline colour", "\u001b[1;31m\u001b[58;2;255;0;0mX", boldRed],
    ["a 256-colour underline colour", "\u001b[58;5;31mX", null],
    [
      "a colon-form underline colour",
      "\u001b[4m\u001b[58:2::255:0:0mX",
      { textDecorationLine: "underline" },
    ],
    ["extra fields in a colon-form indexed underline colour", "\u001b[58:5:0:32mX", null],
    [
      "extra fields in a colon-form indexed colour",
      "\u001b[38:5:1:4mX",
      { color: TERMINAL_PALETTES.dark[1] },
    ],
    [
      "a true colour with its fields after colons",
      "\u001b[38;2:255:0:0;1mX",
      { color: "rgb(255,0,0)", fontWeight: "600" },
    ],
    [
      "an indexed colour with its index after a colon",
      "\u001b[38;5:1;4mX",
      { color: TERMINAL_PALETTES.dark[1], textDecorationLine: "underline" },
    ],
    [
      "a semicolon-form colour value that looks like a colour code",
      "\u001b[38;5;38;2:1:2:3mX",
      { color: "rgb(0,175,215)", opacity: 0.65 },
    ],
  ])("reads %s without disturbing the other attributes", (_, input, style) => {
    const text = normalizeTerminalOutput(input).text;
    expect(terminalOutputSpans(text, TERMINAL_PALETTES.dark)).toEqual([{ text: "X", style }]);
    for (let cut = 1; cut < input.length; cut += 1) {
      expect(feed([input.slice(0, cut), input.slice(cut)]).text).toBe(text);
    }
  });

  it("gives badge text at least 3:1 on the dark palette's coloured backgrounds", () => {
    const text = normalizeTerminalOutput("\u001b[42m PASS \u001b[1;37;41m FAIL ").text;
    const spans = terminalOutputSpans(text, TERMINAL_PALETTES.dark);
    expect(spans.map((span) => span.style?.color)).toEqual(["#1f2328", "#1f2328"]);
  });

  it("collapses the rest into plain text past the span limit", () => {
    const text = normalizeTerminalOutput("\u001b[31mx\u001b[32my".repeat(50)).text;
    const limited = terminalOutputSpans(text, TERMINAL_PALETTES.light, 10);
    expect(limited.length).toBe(11);
    expect(limited.at(-1)?.style).toBeNull();
    expect(limited.map((span) => span.text).join("")).toBe("xy".repeat(50));
  });
});
