import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  McpServerName,
  ProjectId,
  type ResolvedMcpServer,
} from "@t3tools/contracts";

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

const routedFrom = (configured: ResolvedMcpServer["transport"]) => ({ ...routed, configured });

it("allows a route only while settings write its server as they did when it was made", () => {
  const thread = { projectId };
  // Sessions route the expanded config; settings keep the references.
  const written = settingsWith("${NOTES_URL:-https://notes.example/mcp}", "Bearer ${TOKEN}");
  const { transport } = written.mcpServers[routed.name]!;
  assert.isTrue(gatewayStillAllows(written, thread, routedFrom(transport)));
  // A read gives the same config in another order, or a field left undefined.
  const { type, ...rest } = transport;
  assert.isTrue(
    gatewayStillAllows(written, thread, routedFrom({ ...rest, oauth: undefined, type } as never)),
  );
  const changed: ReadonlyArray<readonly [url: string, authorization: string]> = [
    // Another default, though what it filled in before still fits it.
    ["${NOTES_URL:-https://other.example/mcp}", "Bearer ${TOKEN}"],
    ["${NOTES_URL}", "Bearer ${TOKEN}"],
    ["${OTHER_URL:-https://notes.example/mcp}", "Bearer ${TOKEN}"],
    ["${NOTES_URL:-https://notes.example/mcp}", "Token ${TOKEN}"],
    ["${NOTES_URL:-https://notes.example/mcp}", "Bearer other"],
  ];
  for (const [url, authorization] of changed) {
    assert.isFalse(
      gatewayStillAllows(settingsWith(url, authorization), thread, routedFrom(transport)),
      `${url} ${authorization}`,
    );
  }
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
});

it("ends a route when the project defines the same server itself", () => {
  const settings = settingsWith("https://notes.example/mcp", "Bearer abc123");
  const own = {
    ...settings,
    projectSettingsOverrides: { [projectId]: { mcpServers: settings.mcpServers } },
  };
  assert.isFalse(gatewayStillAllows(own, { projectId }, routed));
  assert.isTrue(gatewayStillAllows(own, { projectId }, { ...routed, projectId }));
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
