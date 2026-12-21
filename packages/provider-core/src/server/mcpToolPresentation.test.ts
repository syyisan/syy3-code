import { describe, expect, it } from "@effect/vitest";
import { extractStreamedToolField, mcpToolPresentation } from "./mcpToolPresentation.ts";

describe("mcpToolPresentation", () => {
  it.each([
    "javascript:alert(1)",
    "file:///tmp/logo.png",
    "not a URL",
    "https://example.com/" + "x".repeat(4096),
  ])("ignores an invalid logo %s", (iconUrl) => {
    expect(
      mcpToolPresentation({
        serverName: "weather",
        toolName: "get_weather",
        iconUrl,
        title: "x".repeat(161),
      }),
    ).toEqual({
      title: "get weather",
      toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
    });
  });
});

describe("extractStreamedToolField", () => {
  it.each([
    ["a value still being written", '{"file_path": "/w/a', null],
    ["a finished value", '{"file_path": "/w/a.ts", "content": "x', { file_path: "/w/a.ts" }],
    ["an escaped quote", String.raw`{"command": "echo \"hi\"", `, { command: 'echo "hi"' }],
    ["a nested field", '{"edits": [{"path": "/w/b.ts"}], ', null],
    ["a field named inside a string", String.raw`{"content": "{\"path\": \"x\"}", `, null],
    ["an empty value", '{"command": "", ', null],
  ])("reads %s", (_, json, expected) => {
    expect(extractStreamedToolField(json)).toEqual(expected);
  });
});
