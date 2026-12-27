import { assert, it } from "@effect/vitest";

import { mcpStartupDetail } from "./mcpStartupDetail.ts";

it.each([
  {
    what: "a plain error as it is",
    message: "handshaking with MCP server failed: connection closed",
    shown: "handshaking with MCP server failed: connection closed",
  },
  {
    what: "only the host of an address",
    message: "GET https://me:hunter2@api.example.com/k3y/mcp?token=abc#part returned 401",
    shown: "GET https://api.example.com returned 401",
  },
  {
    what: "no filled in variable, as written or encoded",
    message: "spawn /opt/my key/bin: no such file; tried my%20key",
    shown: "spawn /opt/…/bin: no such file; tried …",
  },
  {
    what: "no credential the agent names itself",
    message: 'sent Authorization: Bearer abc.def and {"api_key":"xyz"} with ACCESS_TOKEN=123',
    shown: 'sent Authorization: Bearer … and {"api_key":"…"} with ACCESS_TOKEN=…',
  },
  { what: "one line", message: "first\n\tsecond\u001b[31m\u202e", shown: "first second [31m" },
  { what: "nothing for an empty message", message: " \n", shown: undefined },
])("shows $what", ({ message, shown }) => {
  assert.strictEqual(mcpStartupDetail(message, ["my key", "1"]), shown);
});

it("cuts a long message short", () => {
  const detail = mcpStartupDetail("😀".repeat(1_000)) ?? "";
  assert.strictEqual([...detail].length, 300);
  assert.isTrue(detail.endsWith("😀…"));
});
