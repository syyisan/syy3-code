import { getFiletypeFromFileName } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { getSyntaxHighlighterPromise } from "./syntaxHighlighting";
import { DIFF_THEME_NAMES } from "./diffRendering";

describe("dialect file types", () => {
  it.each([
    ["src/init.luau", "lua"],
    ["styles/page.xsl", "xml"],
    ["styles/page.xslt", "xml"],
  ])("%s highlights as %s", (path, language) => {
    expect(getFiletypeFromFileName(path)).toBe(language);
  });
});

const SAMPLES = [
  {
    name: "assembly",
    code: "mov eax, 42 ; answer\nret",
    hints: [
      "asm",
      "assembly",
      "s",
      ...["asm", "ASM", "s", "S", "nasm", "NASM"].map((ext) => `src/start.${ext}`),
    ],
  },
  {
    name: "verilog",
    code: "module top(input wire clk);\n  reg [7:0] q; // count\nendmodule",
    hints: ["verilog", "src/top.v", "src/defs.vh"],
  },
  {
    name: "systemverilog",
    code: "module top(input logic clk);\n  always_ff @(posedge clk) q <= 8'd1; // count\nendmodule",
    hints: ["systemverilog", "system-verilog", "src/top.sv", "src/defs.svh"],
  },
  {
    name: "vhdl",
    code: "entity top is\n  port (clk : in std_logic); -- clock\nend entity;",
    hints: ["vhdl", "src/top.vhd", "src/top.vhdl"],
  },
  {
    name: "cuda",
    code: "__global__ void add(int n) {\n  return; // done\n}",
    hints: ["src/add.cu", "src/add.cuh"],
  },
  {
    name: "c++",
    code: "template <class T>\nint size() { return 1; } // one",
    hints: ["hxx", "ipp", "tpp", "inl"].map((ext) => `src/list.${ext}`),
  },
  {
    name: "groovy",
    code: "def version = '1.0' // build\nif (true) { return }",
    hints: ["app/build.gradle"],
  },
  {
    name: "clojure",
    code: '{:paths ["src"] ; sources\n :n 1}',
    hints: ["app/deps.edn"],
  },
  {
    name: "handlebars",
    code: '<p class="a">{{name}}</p>',
    hints: ["views/page.mustache"],
  },
  {
    name: "c# script",
    code: 'var name = "a"; // text\nreturn name;',
    hints: ["app/build.csx"],
  },
  {
    name: "xml",
    code: '<!-- note -->\n<item id="1">text</item>',
    hints: [
      "svg",
      "csproj",
      "fsproj",
      "vbproj",
      "props",
      "targets",
      "nuspec",
      "resx",
      "xaml",
      "plist",
      "storyboard",
      "xib",
      "xsd",
      "wsdl",
      "kml",
      "gpx",
    ].map((ext) => `src/file.${ext}`),
  },
].flatMap(({ name, code, hints }) => hints.map((hint) => ({ name, code, hint })));

it.each(SAMPLES)("highlights $name in $hint", async ({ code, hint }) => {
  const language = hint.includes("/") ? getFiletypeFromFileName(hint) : hint;
  const highlighter = await getSyntaxHighlighterPromise(language);
  for (const theme of Object.values(DIFF_THEME_NAMES)) {
    const { tokens } = highlighter.codeToTokens(code, { lang: language, theme });
    expect(tokens.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(code);
    expect(new Set(tokens.flat().map((token) => token.color)).size).toBeGreaterThan(1);
  }
});
