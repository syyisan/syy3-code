import type { McpServerConfig, McpServerVariable } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { variablesNeedingValue } from "./McpServerSettings.logic";

const stored: McpServerVariable = { name: "KEY", value: "", sensitive: true, valueRedacted: true };
const stdio = (...env: McpServerVariable[]): McpServerConfig => ({
  enabled: true,
  transport: { type: "stdio", command: "docs-mcp", args: [], env },
});
const http = (...headers: McpServerVariable[]): McpServerConfig => ({
  enabled: true,
  transport: { type: "http", url: "https://example.test/mcp", headers },
});

it.each([
  ["renamed", stdio({ ...stored, name: "TOKEN" }), ["TOKEN"]],
  ["no longer sensitive", stdio({ ...stored, sensitive: false }), ["KEY"]],
  ["moved to a header", http(stored), ["KEY"]],
  ["missing its marker", stdio({ name: "KEY", value: "", sensitive: true }), ["KEY"]],
  [
    "pointed at another name",
    stdio({ ...stored, storedAs: { server: "a", variable: "B" } }),
    ["KEY"],
  ],
  ["added blank beside it", stdio(stored, { name: "NEW", value: "", sensitive: true }), ["NEW"]],
  ["left blank", stdio(stored), []],
  ["typed again under a new name", stdio({ ...stored, name: "TOKEN", value: "new" }), []],
  ["removed", stdio(), []],
  [
    "joined by a blank plain variable",
    stdio(stored, { name: "DEBUG", value: "", sensitive: false }),
    [],
  ],
])("asks for a stored secret's value when it is %s: %j", (_change, next, names) => {
  expect(variablesNeedingValue(stdio(stored), next)).toEqual(names);
});

it("lets a server whose secret was already missing be saved unchanged", () => {
  const empty = stdio({ name: "KEY", value: "", sensitive: true });
  expect(variablesNeedingValue(empty, empty)).toEqual([]);
});
