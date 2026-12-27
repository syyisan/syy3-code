import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, McpServerName, ProjectId } from "@t3tools/contracts";

import { gatewayServesThread, gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const projectId = ProjectId.make("project:notes");

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});

it("follows the thread's own switches and the link that started it", () => {
  const settings = settingsWith("https://notes.example/mcp", "Bearer abc123");
  assert.isFalse(gatewayStillAllows(settings, null, routed));
  assert.isFalse(
    gatewayStillAllows(
      settings,
      { projectId, toolOverrides: { mcpServers: { notes: false } } },
      routed,
    ),
  );
  const link = { sessionId: "laptop", label: "laptop" };
  for (const [linkOrigin, served] of [
    [{ ...link, access: "approval-required" as const }, false],
    [{ ...link, access: "auto" as const }, false],
    // Recorded before links kept their access.
    [link, false],
    [{ ...link, access: "full-access" as const }, true],
    [{ ...link, access: "auto" as const, adopted: true as const }, true],
  ] as const) {
    assert.equal(gatewayServesThread({ linkOrigin }), served);
    assert.equal(gatewayStillAllows(settings, { projectId, linkOrigin }, routed), served);
  }
});
