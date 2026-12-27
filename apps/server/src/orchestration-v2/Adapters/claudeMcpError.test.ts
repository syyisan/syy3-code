import { assert, it } from "@effect/vitest";

import { claudeMcpError } from "./claudeMcpError.ts";

it.each([
  {
    error: "Streamable HTTP error: Error POSTing to endpoint (HTTP 401): token k3y-abc is invalid",
    kept: "HTTP 401",
  },
  { error: "SSE error: Non-200 status code (404)", kept: "status code (404)" },
  { error: "MCP error -32000: Connection closed", kept: "MCP error -32000: Connection closed" },
  { error: "connection timed out after 30000ms", kept: "connection timed out after 30000ms" },
  { error: "spawn /opt/k3y-abc/bin ENOENT", kept: "ENOENT" },
  { error: "the key k3y-abc has no access", kept: undefined },
  { error: undefined, kept: undefined },
])("keeps $kept of $error", ({ error, kept }) => {
  assert.strictEqual(claudeMcpError(error), kept);
});
