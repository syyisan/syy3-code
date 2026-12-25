import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { loadConfigFromFile } from "vite-plus";

const LIVE_ORIGIN = "http://127.0.0.1:3999";

async function loadWebConfig(mode: "development" | "test") {
  const loaded = await loadConfigFromFile(
    { command: "serve", mode },
    `${import.meta.dirname}/../vite.config.ts`,
  );
  return loaded!.config;
}

describe("web vite config", () => {
  beforeEach(() => {
    vi.stubEnv("T3CODE_SINGLE_ORIGIN_DEV", undefined);
    vi.stubEnv("T3CODE_DEV_WEB_HOST", undefined);
    vi.stubEnv("T3CODE_PORT", "3999");
    vi.stubEnv("T3CODE_HOST", "127.0.0.1");
    vi.stubEnv("HOST", "127.0.0.1");
    vi.stubEnv("VITE_HTTP_URL", LIVE_ORIGIN);
    vi.stubEnv("VITE_WS_URL", "ws://127.0.0.1:3999");
    vi.stubEnv("VITE_DEV_SERVER_URL", LIVE_ORIGIN);
    vi.stubEnv("VITE_T3CODE_RELAY_URL", LIVE_ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ignores an inherited live server when it serves tests", async () => {
    const config = await loadWebConfig("test");

    expect(config.server?.proxy).toBeUndefined();
    expect(config.server?.hmr).toBeUndefined();
    expect(JSON.stringify(config.define)).not.toContain("3999");
    // Vite copies VITE_ names from the process into import.meta.env by itself.
    expect(process.env.VITE_DEV_SERVER_URL).toBeUndefined();
  });

  it("still proxies the dev server to the configured backend", async () => {
    vi.stubEnv("VITEST", undefined);
    const config = await loadWebConfig("development");

    expect(config.server?.proxy).toMatchObject({ "/api": { target: `${LIVE_ORIGIN}/` } });
    expect(config.define).toMatchObject({
      "import.meta.env.VITE_HTTP_URL": JSON.stringify(LIVE_ORIGIN),
    });
  });
});
