import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { formatHostedThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";

import {
  fileReadExcerpt,
  isJsonToolText,
  threadActionReference,
  turnItemOutputImages,
  turnItemOutputText,
} from "./itemDetail.ts";

describe("isJsonToolText", () => {
  it.each([
    ['{"screenshot":{"mimeType":"image/png"}}', true],
    ['[{"threadId":"thread-1"}]', true],
    ['{\n\n  "status": "completed"\n}', true],
    ['{\n  "count": 1\n}\n\n{\n  "count": 2\n}', true],
    ['{"id":1}\n{"id":2}', true],
    ['{"id":1}\n{"id":-9007199254740993}', true],
    ["false", true],
    ["null", true],
    ["42", true],
    ['"completed"', true],
    ['{"partial":', false],
    ['{"count":1}\n\nFinished.', false],
    ['{"count":1}\nFinished.', false],
    ['{"id":1}\n{"id":', false],
    ["1\n2\n3", false],
    ["No output.", false],
    ["", false],
  ] as const)("classifies %j as JSON: %s", (text, expected) => {
    expect(isJsonToolText(text)).toBe(expected);
  });
});

function toolItem(output: unknown): Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }> {
  return {
    id: TurnItemId.make("images"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
    type: "dynamic_tool",
    toolName: "screenshots",
    input: {},
    output,
  };
}

describe("fileReadExcerpt", () => {
  const path = "/repo/src/main.ts";
  const excerpt = { path, startLine: 21, lines: ["  const rows = [", "", "\t];"] };

  it.each([
    {
      output: {
        type: "text",
        file: { filePath: path, startLine: 21, numLines: 3, content: "  const rows = [\n\n\t];\n" },
      },
    },
    { output: "   21\t  const rows = [\n   22\t\n   23\t\t];" },
    {
      output: [
        {
          type: "text",
          text: `Read file ${path}, lines 21-23\r\n21:   const rows = [\r\n22:\r\n23: \t];`,
        },
      ],
    },
  ])("keeps the original indentation, blank lines, and offset in %j", ({ output }) => {
    const item = { ...toolItem(output), toolName: "Read", input: { file_path: path } };
    expect(fileReadExcerpt(item)).toEqual(excerpt);
  });

  const cut = "\n… output truncated for transport";
  it.each([
    { name: "an object", output: `{"type":"text","file":{"content":"const a${cut}` },
    { name: "an array", output: `[{"type":"text","text":"const a${cut}` },
    {
      name: "an object beside images",
      output: [
        { type: "text", text: `{"content":"const a${cut}` },
        { type: "image", mimeType: "image/png" },
      ],
    },
  ])("does not show $name the server cut as the file's content", ({ output }) => {
    const item = { ...toolItem(output), toolName: "Read", input: { file_path: path } };
    expect(fileReadExcerpt(item)).toBeNull();
  });

  it("keeps plain file text the server cut", () => {
    const item = { ...toolItem(`const a${cut}`), toolName: "Read", input: { file_path: path } };
    expect(fileReadExcerpt(item)?.lines[0]).toBe("const a");
  });

  const body = "  const rows = [\n\n\t];";
  it.each([
    { name: "Cursor SDK", output: { content: body + "\n", totalLines: 4, fileSize: 22 } },
    {
      name: "Claude structured",
      output: {
        type: "text",
        file: { filePath: path, content: body, startLine: 1, numLines: 3, totalLines: 3 },
      },
    },
    {
      name: "Antigravity's child projection",
      output: "1:   const rows = [\n2:\n3: \t];",
      input: { Path: path, path },
    },
    { name: "Pi plain text", output: body },
    {
      name: "Kiro's ACP file envelope",
      output: {
        message:
          '<file name="' +
          path +
          '" language="typescript" >\n<content>\n' +
          body +
          "\n</content>\n</file>",
      },
    },
    { name: "Muse tool output", output: body, toolName: "read_file" },
    {
      name: "fx numbered ACP text",
      output: [
        {
          type: "content",
          content: {
            type: "text",
            text:
              "<path>" + path + "</path>\n<content>\n1\t  const rows = [\n2\t\n3\t\t];\n</content>",
          },
        },
      ],
    },
    { name: "generic ACP raw output", output: { content: body } },
    {
      name: "OpenCode 2",
      output: [
        {
          type: "text",
          text: "Read file " + path + ", lines 1-3\n1:   const rows = [\n2:\n3: \t];",
        },
      ],
    },
  ])("shows a whole $name read without line numbers", ({ output, input, toolName }) => {
    expect(
      fileReadExcerpt({
        ...toolItem(output),
        toolName: toolName ?? "Read",
        input: input ?? { path },
      }),
    ).toEqual({ path, startLine: null, lines: excerpt.lines });
  });

  const openCodeRef = {
    driver: ProviderDriverKind.make("opencode"),
    nativeId: "read",
    strength: "strong",
  } as const;
  it.each([
    {
      text: body,
      note: "[Showing lines 21-23 of 100. Use offset=24 to continue.]",
      input: { path, offset: 21 },
      nativeItemRef: null,
      startLine: 21,
    },
    {
      text: "1:   const rows = [\n2:\n3: \t];",
      note: "(Output capped at 50 KB. Showing lines 1-3. Use offset=4 to continue.)",
      input: { filePath: path },
      nativeItemRef: null,
      startLine: 1,
    },
    {
      text: "21:   const rows = [\n22:\n23: \t];",
      note: "(Showing lines 21-23 of 100. Use offset=24 to continue.)\n\n<system-reminder>\nProject instructions\n</system-reminder>",
      input: { filePath: path, offset: 21 },
      nativeItemRef: openCodeRef,
      startLine: 21,
    },
  ])(
    "keeps the continuation note $note separate from the file content",
    ({ text, note, input, nativeItemRef, startLine }) => {
      const item = { ...toolItem(text + "\n\n" + note), toolName: "read", input, nativeItemRef };
      expect(fileReadExcerpt(item)).toEqual({ ...excerpt, startLine, note });
    },
  );

  it("shows the available lines from an fx preview clipped before the closing tag", () => {
    const item = {
      ...toolItem("<path>" + path + "</path>\n<content>\n21\t  const rows = [\n22\t"),
      toolName: "Read",
      input: { path, start_line: 21, line_count: 3 },
    };
    expect(fileReadExcerpt(item)).toEqual({
      path,
      startLine: 21,
      lines: excerpt.lines.slice(0, 2),
    });
  });

  it("leaves tab-separated values in the source of an unnumbered read", () => {
    const item = {
      ...toolItem("1\tred\n2\tblue\n"),
      toolName: "Read",
      input: { path: "colors.tsv" },
    };
    expect(fileReadExcerpt(item)).toEqual({
      path: "colors.tsv",
      startLine: null,
      lines: ["1\tred", "2\tblue"],
    });
  });

  it("keeps an EOF marker that belongs to an unnumbered file read", () => {
    const item = {
      ...toolItem("intro\n\n(End of file - total 50 lines)\n\nmore markdown text after example"),
      toolName: "read",
      input: { path: "/repo/docs.md" },
    };
    expect(fileReadExcerpt(item)).toEqual({
      path: "/repo/docs.md",
      startLine: null,
      lines: [
        "intro",
        "",
        "(End of file - total 50 lines)",
        "",
        "more markdown text after example",
      ],
    });
  });

  it("keeps a system reminder after the EOF footer as a note", () => {
    const note = "<system-reminder>\nProject instructions\n</system-reminder>";
    const item = {
      ...toolItem("1:   const rows = [\n2:\n3: \t];\n\n(End of file - total 3 lines)\n\n" + note),
      toolName: "read",
      input: { filePath: path },
    };
    expect(fileReadExcerpt(item)).toEqual({ ...excerpt, startLine: null, note });
  });

  it("removes line prefixes from OpenCode reads without an EOF footer", () => {
    const item = {
      ...toolItem("1: hello\n2: </content> literal\n3: world"),
      toolName: "read",
      input: { filePath: path },
    };
    expect(fileReadExcerpt({ ...item, nativeItemRef: openCodeRef })).toEqual({
      path,
      startLine: null,
      lines: ["hello", "</content> literal", "world"],
    });
    expect(fileReadExcerpt(item)?.lines).toEqual(["1: hello", "2: </content> literal", "3: world"]);
  });

  it("omits startLine for an empty file read", () => {
    const output = {
      type: "text",
      file: { filePath: path, content: "", startLine: 1, numLines: 0, totalLines: 10 },
    };
    expect(
      fileReadExcerpt({ ...toolItem(output), toolName: "Read", input: { file_path: path } }),
    ).toEqual({ path, startLine: null, lines: [] });
  });

  it.each([
    `Read file ${path}, lines 21-23\n21: first\n23: third`,
    `Read file ${path}, lines 21-22\n21: first\n22: second\nOutput truncated`,
    "The file could not be read.",
  ])("keeps unrecognized output available as text: %j", (output) => {
    const item = toolItem(output);
    expect(fileReadExcerpt(item)).toBeNull();
  });
});

describe("tool image output parsing", () => {
  it.each(["image-only", "summary", "json"] as const)(
    "keeps structured fields beside %s content",
    (shape) => {
      const content = [
        { type: "image", mimeType: "image/png" },
        ...(shape === "image-only"
          ? []
          : [{ type: "text", text: shape === "summary" ? "Sunny" : '{"temp":21}' }]),
      ];
      for (const structuredContent of [
        { temp: 21 },
        { type: "text", text: "Sunny", temp: 21 },
        { content: [{ type: "text", text: "Sunny" }], temp: 21 },
      ]) {
        const item = toolItem({ structuredContent, content });
        expect(turnItemOutputText(item)).toBe(JSON.stringify(structuredContent, null, 2));
        expect(turnItemOutputImages(item)).toHaveLength(1);
      }
      for (const structuredContent of [null, {}, [], "", undefined]) {
        expect(turnItemOutputText(toolItem({ structuredContent, content }))).toBe(
          shape === "image-only" ? null : shape === "summary" ? "Sunny" : '{\n  "temp": 21\n}',
        );
        expect(
          turnItemOutputText(
            toolItem({ structuredContent, content: [{ type: "text", text: "   " }] }),
          ),
        ).toBeNull();
      }
      const unrecognized = {
        structuredContent: null,
        content: [{ type: "audio", data: "abc" }],
      };
      expect(turnItemOutputText(toolItem(unrecognized))).toBe(
        JSON.stringify(unrecognized, null, 2),
      );
      expect(
        turnItemOutputText(
          toolItem({
            content: [{ type: "text", text: "File contents" }],
            structuredContent: { path: "read.ts", ready: true },
          }),
        ),
      ).toBe("File contents");
    },
  );
  it.each(["array", "content", "structured"] as const)(
    "keeps markers for images beyond the served positions in %s output",
    (shape) => {
      // Detail responses retain image metadata after the server strips image bytes.
      const image = { type: "image", mimeType: "image/png" };
      const blocks = Array.from({ length: 8 }, () => ({ ...image }));
      const wrap = (content: unknown[]) =>
        shape === "array"
          ? content
          : shape === "structured"
            ? { content, structuredContent: { temp: 21 } }
            : { content };
      const withinLimit = toolItem(wrap(blocks));
      expect(turnItemOutputText(withinLimit)).toBe(
        shape === "structured" ? '{\n  "temp": 21\n}' : null,
      );
      expect(turnItemOutputImages(withinLimit)).toHaveLength(8);

      const overflow = toolItem(
        wrap([
          ...blocks,
          { type: "text", text: "Two additional screenshots:" },
          { ...image, sizeBytes: 100 },
          { type: "image", source: { type: "base64", media_type: "image/jpeg" } },
        ]),
      );
      expect(turnItemOutputImages(overflow)).toHaveLength(8);
      expect(turnItemOutputText(overflow)).toBe(
        (shape === "structured" ? '{\n  "temp": 21\n}' : "Two additional screenshots:") +
          "\n[image]\n[image]",
      );
    },
  );
});

describe("viewed image previews", () => {
  function readItem(output: unknown, viewedImagePath?: string): OrchestrationV2TurnItem {
    return {
      ...(toolItem(output) as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>),
      toolName: "Read",
      ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
    };
  }
  const PNG = "iVBORw0KGgo".repeat(8);

  it.each([
    ["stored", { data: PNG }, { base64: PNG }],
    ["stripped", { sizeBytes: 66 }, { sizeBytes: 66 }],
  ])("shows only the viewed image for Claude's %s Read result", (_, body, fileBody) => {
    const output = {
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", ...body } }],
      structuredContent: {
        type: "image",
        file: { type: "image/png", originalSize: 66, ...fileBody },
      },
    };
    const viewed = readItem(output, "/repo/shot.png");

    expect(turnItemOutputImages(viewed)).toEqual([]);
    expect(turnItemOutputText(viewed)).toBeNull();
    for (const viewedImagePath of [undefined, "/repo/notes.txt", "/repo/sh\not.png"]) {
      expect(turnItemOutputImages(readItem(output, viewedImagePath))).toHaveLength(1);
    }
  });

  it("keeps a Read's text beside the viewed image without an image marker", () => {
    const viewed = readItem(
      {
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", mimeType: "image/png", sizeBytes: 66 },
        ],
      },
      "/repo/shot.png",
    );

    expect(turnItemOutputImages(viewed)).toEqual([]);
    expect(turnItemOutputText(viewed)).toBe("Read image file [image/png]");
  });
});

describe("tool text output formatting", () => {
  it("shows a Claude MCP result's JSON text once when the envelope includes metadata", () => {
    const payload = { projects: [{ id: "project-1", title: "Example" }], nextCursor: 20 };
    const output = {
      content: JSON.stringify(payload),
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "T3 Code", version: "0.1.14" } },
      structuredContent: payload,
    };
    expect(turnItemOutputText(toolItem(output))).toBe(JSON.stringify(payload, null, 2));
  });

  it.each([
    '{"id":1234567890123456789,"name":"x"}',
    '{"id":1}\n{"id":-9007199254740993}',
    '{"id":9.007199254740993e15}',
    '{"id":1e309}',
    '{"ratio":1e-400}',
    '{"price":123456789012345.6789}',
    '{"ratio":0.1234567890123456789}',
    '{"reading":-0}',
    '{"reading":-0.0e9}',
  ])("keeps %j as returned when parsing would change a number", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
  });

  it.each([
    '{"port":80,"port":443}',
    '{"server":{"port":80,"p\\u006frt":443}}',
    '{"id":1}\n{"id":2,"id":3}',
  ])("keeps %j as returned when an object repeats a key", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
  });

  it.each(['{"total":2,"1":"a","0":"b"}', '{"10":1,"9":2}'])(
    "keeps %j as returned when stringifying would reorder its keys",
    (text) => {
      expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
    },
  );

  it.each([
    '{"id":42,"note":"12345678901234567890"}',
    '[{"port":80},{"port":443,"note":"port"}]',
    '{"price":1.50,"rate":25e-1}',
    '{"ratio":0.00e-400}',
    '{"2":1,"10":2,"a":3}',
  ])("still pretty-prints %j", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(
      JSON.stringify(JSON.parse(text), null, 2),
    );
  });

  it.each([
    ['{"a":1}\n\n{"b":2}', '{\n  "a": 1\n}\n\n{\n  "b": 2\n}'],
    ['{"a":1}\nnot json\n{"b":2}', '{"a":1}\nnot json\n{"b":2}'],
  ])("formats %j line by line only when every line is JSON", (text, expected) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(expected);
  });

  it("shows the lines of a structured file read past the excerpt cap, not its JSON", () => {
    const filePath = "/repo/src/main.ts";
    const content = Array.from({ length: 2_001 }, (_, index) => `line ${index + 1}`).join("\n");
    const item = {
      ...toolItem({ type: "text", file: { filePath, content, startLine: 1, numLines: 2_001 } }),
      toolName: "Read",
      input: { file_path: filePath },
    };
    expect(turnItemOutputText(item)).toBe(content);
  });
});

describe("ACP tool call content output", () => {
  it("shows the text of ACP content entries, not their JSON", () => {
    // ACP agents report a tool's result as content entries; the adapter stores them when no rawOutput is sent.
    const output = [
      { type: "content", content: { type: "text", text: "Cloud config is up to date." } },
      { type: "content", content: { type: "text", text: "2 profiles loaded." } },
    ];
    expect(turnItemOutputText(toolItem(output))).toBe(
      "Cloud config is up to date.\n2 profiles loaded.",
    );
  });
});

describe("MCP app tool output", () => {
  it("shows the tool result, not the app wrapper", () => {
    const text = "Notice\nview\tcount\n/home\t42";
    const item = toolItem({
      t3McpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "aggregate_rum_events",
        resourceUri: "ui://repro/dataviz",
      },
      result: { content: [{ type: "text", text }] },
    });
    expect(turnItemOutputText(item)).toBe(text);
  });

  it("reads a result with metadata and marks images it cannot preview", () => {
    const item = toolItem({
      t3McpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "chart",
        resourceUri: "ui://repro/chart",
      },
      result: {
        content: [
          { type: "text", text: "chart" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        _meta: { "ui/resourceUri": "ui://repro/chart" },
      },
    });
    expect(turnItemOutputText(item)).toBe("chart\n[image]");

    const bounded = toolItem({
      t3McpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "chart",
        resourceUri: "ui://repro/chart",
      },
      result: [
        { type: "text", text: "chart" },
        { type: "image", mimeType: "image/png" },
      ],
    });
    expect(turnItemOutputText(bounded)).toBe("chart\n[image]");
  });
});

describe("file search output text", () => {
  function searchItem(
    results: Extract<OrchestrationV2TurnItem, { type: "file_search" }>["results"],
  ): OrchestrationV2TurnItem {
    const {
      toolName: _toolName,
      input: _input,
      output: _output,
      ...base
    } = toolItem(null) as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
    return { ...base, type: "file_search", pattern: "needle", results };
  }

  it("prints matches under one heading per file", () => {
    expect(
      turnItemOutputText(
        searchItem([
          { fileName: "src/one.ts", line: 2, preview: "  const needle = 1;" },
          { fileName: "src/two.ts", line: 7, column: 3, preview: "needle()" },
          { fileName: "src/one.ts", line: 9, preview: "return needle;" },
        ]),
      ),
    ).toBe("src/one.ts\n2:   const needle = 1;\n9: return needle;\n\nsrc/two.ts\n7:3: needle()");
  });

  it("keeps a plain file list one path per line", () => {
    expect(turnItemOutputText(searchItem([{ fileName: "a.ts" }, { fileName: "b.ts" }]))).toBe(
      "a.ts\nb.ts",
    );
  });
});

describe("threadActionReference", () => {
  const here = EnvironmentId.make("environment-a");
  const there = EnvironmentId.make("environment-b");
  const target = ThreadId.make("thread-target");
  const link = formatHostedThreadLink({ environmentId: there, threadId: target }, "Target");
  const action = (
    toolName: string,
    input: unknown,
    output: unknown = { threadId: target },
    status: "completed" | "running" = "completed",
  ) => threadActionReference({ ...toolItem(output), toolName, input, status }, here);

  it("names the thread a finished call wrote to, launched or stopped", () => {
    for (const tool of ["send", "send_attachments", "launch", "interrupt"]) {
      expect(action(`t3-code.t3_thread_${tool}`, {})).toEqual({
        threadId: target,
        environmentId: here,
      });
    }
    expect(action("t3-code.t3_thread_read", {})).toBeNull();
    expect(action("other.t3_thread_send", {})).toBeNull();
    expect(action("t3-code.t3_thread_send", {}, { threadId: target }, "running")).toBeNull();
    expect(
      action("t3-code.t3_thread_send", {}, { isError: true, structuredContent: {} }),
    ).toBeNull();
    // Attachments sent without a target go to the calling thread.
    expect(
      action("t3-code.t3_thread_send_attachments", {}, { threadId: toolItem(null).threadId }),
    ).toBeNull();
  });

  it("finds the thread's environment in the call or its link, and guesses neither", () => {
    const elsewhere = { threadId: target, environmentId: there };
    expect(action("t3-code.t3_thread_send", { environmentId: there })).toEqual(elsewhere);
    expect(action("t3-code.t3_thread_send", {}, { threadId: target, link })).toEqual(elsewhere);
    const summarized = { truncated: true, summary: "Long message" };
    expect(action("t3-code.t3_thread_send", summarized, { threadId: target, link })).toEqual(
      elsewhere,
    );
    expect(action("t3-code.t3_thread_send", summarized)).toBeNull();
  });
});
