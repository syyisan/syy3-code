import { describe, expect, it } from "@effect/vitest";

import { isSettingsConfigPending } from "./sharedSettings.ts";

describe("isSettingsConfigPending", () => {
  const ready = { connection: { phase: "connected" as const }, serverConfig: {} };
  const awaitingConfig = { connection: { phase: "connected" as const }, serverConfig: null };
  const connecting = { connection: { phase: "connecting" as const }, serverConfig: null };
  const offline = { connection: { phase: "offline" as const }, serverConfig: null };

  it("waits while an environment is connecting or its config is arriving, unless one is ready", () => {
    expect(isSettingsConfigPending([offline, connecting])).toBe(true);
    expect(isSettingsConfigPending([awaitingConfig])).toBe(true);
    expect(isSettingsConfigPending([connecting, ready])).toBe(false);
    expect(isSettingsConfigPending([offline])).toBe(false);
  });
});
