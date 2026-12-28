import { expect, it } from "@effect/vitest";
import type { EnvironmentPlugin } from "@t3tools/contracts";

import { resolveEnvironmentPlugin } from "./plugins.ts";

const plugin = (entryUrl: string | null): EnvironmentPlugin => ({
  manifest: {
    id: "sample",
    name: "Sample",
    version: "1.0.0",
    runtime: { type: "static" },
    slots: ["modal"],
    subscriptions: [],
  },
  enabled: true,
  status: "active",
  entryUrl,
  sidecarPort: null,
});

it.each([
  [
    "a page of this plugin",
    "/api/m3-plugins/frame/token/index.html?m3_plugin_id=sample",
    "https://remote.test/api/m3-plugins/frame/token/index.html?m3_plugin_id=sample",
    false,
  ],
  ["no page", null, null, false],
  // Needs the user's own session, which a frame must not have.
  ["an older server's page", "/api/m3-plugins/static/sample/index.html", null, true],
  ["an address on another site", "https://elsewhere.test/api/m3-plugins/frame/token/", null, true],
  ["a script", "javascript:alert(1)", null, true],
])("resolves %s on the environment's address", (_label, entryUrl, frameUrl, needsServerUpdate) => {
  expect(resolveEnvironmentPlugin(plugin(entryUrl), "https://remote.test/")).toMatchObject({
    frameUrl,
    needsServerUpdate,
  });
});
