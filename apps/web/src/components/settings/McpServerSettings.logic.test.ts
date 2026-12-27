import type { McpServerConfig, McpServerOAuth, McpServerVariable } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { addsOAuthClient, mcpServerWrite, variablesNeedingValue } from "./McpServerSettings.logic";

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

it("keeps a saved OAuth client secret only on its server's origin", () => {
  const redacted = { value: "", sensitive: true, valueRedacted: true };
  const mail = (path: string, clientSecret: McpServerOAuth["clientSecret"]): McpServerConfig => ({
    enabled: true,
    transport: {
      type: "http",
      url: `https://${path}`,
      headers: [],
      oauth: { clientId: "mine", ...(clientSecret && { clientSecret }) },
    },
  });
  const saved = mail("example.test/mcp", redacted);
  const needed = (next: McpServerConfig) => variablesNeedingValue(saved, next);
  expect(needed(mail("example.test/v2", redacted))).toEqual([]);
  expect(needed(mail("other.test/mcp", redacted))).toEqual(["clientSecret"]);
  expect(needed(mail("other.test/mcp", { value: "new", sensitive: true }))).toEqual([]);
  expect(needed(mail("example.test/mcp", { value: "", sensitive: true }))).toEqual([
    "clientSecret",
  ]);
});

it("takes no new OAuth client, and says when a saved one is deleted", () => {
  const plain = http();
  if (plain.transport.type !== "http") throw new Error("not a URL server");
  const withClient = { ...plain, transport: { ...plain.transport, oauth: { clientId: "mine" } } };
  expect(addsOAuthClient(plain, withClient)).toBe(true);
  expect(addsOAuthClient(undefined, withClient)).toBe(true);
  expect(addsOAuthClient(withClient, withClient)).toBe(false);
  expect(mcpServerWrite(withClient, plain)).toEqual({
    ...plain,
    transport: { ...plain.transport, oauth: null },
  });
  expect(mcpServerWrite(plain, plain)).toEqual(plain);
});
