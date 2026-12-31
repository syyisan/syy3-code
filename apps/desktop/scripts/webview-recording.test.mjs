import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "vite-plus/test";

import { PREVIEW_WEBVIEW_PREFERENCES } from "../src/preview/WebviewPreferences.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const require = NodeModule.createRequire(import.meta.url);

// CI has Xvfb, the Electron runtime, and its libraries; a developer's machine may lack any of them.
const electron = (() => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This script test has no Effect runtime.
  if (NodeOS.platform() !== "linux") return null;
  try {
    const path = NodePath.join(
      NodePath.dirname(require.resolve("electron/package.json")),
      "dist/electron",
    );
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    NodeChildProcess.execFileSync(path, ["--version"], { env, stdio: "ignore" });
    NodeChildProcess.execFileSync("sh", ["-c", "command -v xvfb-run"], { stdio: "ignore" });
    return path;
  } catch {
    return null;
  }
})();

const PAGES = {
  unpainted: "<!doctype html><p>text</p>",
  darkScheme: "<!doctype html><meta name=color-scheme content=dark><p>text</p>",
  translucent: "<!doctype html><body style='background:rgba(255,0,0,.5)'><p>text</p>",
  dark: "<!doctype html><body style='background:#102030;color:#fff'><p>text</p>",
};
const EXPECTED = {
  unpainted: [255, 255, 255],
  darkScheme: [18, 18, 18],
  translucent: [255, 127, 127],
  dark: [16, 32, 48],
};

describe.skipIf(electron === null)("preview guest recordings", () => {
  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Starts a real Electron app that a slow CI runner stretches past 15 s; its own 60 s limit must end first to report why.
  it("records each page's background as the screen shows it", { timeout: 75_000 }, async () => {
    const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "webview-recording-"));
    try {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      await execFile(
        "xvfb-run",
        [
          "-a",
          electron,
          // CI runners do not allow the Chromium sandbox's user namespaces.
          "--no-sandbox",
          "--ozone-platform=x11",
          NodePath.join(import.meta.dirname, "webview-recording-app.cjs"),
          PREVIEW_WEBVIEW_PREFERENCES,
          JSON.stringify(PAGES),
          profile,
        ],
        { env, timeout: 60_000, killSignal: "SIGKILL" },
      );
      const results = JSON.parse(
        NodeFS.readFileSync(NodePath.join(profile, "result.json"), "utf8"),
      );
      for (const [page, expected] of Object.entries(EXPECTED)) {
        for (const [source, color] of Object.entries(results[page])) {
          // Video stores color at a lower precision than the screen.
          const error = Math.max(...color.map((value, index) => Math.abs(value - expected[index])));
          expect(error, `${page} ${source}: ${color}`).toBeLessThanOrEqual(16);
        }
      }
    } finally {
      NodeFS.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
