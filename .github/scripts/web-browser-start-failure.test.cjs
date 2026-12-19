const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { isBrowserStartFailure } = require("./web-browser-start-failure.cjs");

const script = path.join(__dirname, "web-browser-start-failure.cjs");

const summary = (files) => `
 Test Files  ${files}
      Tests  1312 passed (1312)
     Errors  1 error
`;

const unhandled = (message) => `
⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯

Vitest caught 1 unhandled error during the test run.

⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯
${message}
`;

const sessionError = unhandled(
  'Error: Failed to connect to the browser session "7d47fa45-e813-41ad-963b-90e683d94a10" [browser (chromium)] within the timeout.',
);
const iframeError = unhandled(
  'Error: Failed to run the test D:/a/x/PullRequestDetailPanel.permissions.browser.test.tsx.\n\nCaused by: Error: The iframe "D:/a/x/PullRequestDetailPanel.permissions.browser.test.tsx" did not become ready within 60000ms. The tester likely failed to initialize.',
);
const connectError = unhandled(
  "Error: Failed to run the test D:/a/x/VoiceSettingsPanel.browser.test.tsx.\n\nCaused by: Error: Cannot connect to the server in 60 seconds",
);

test("accepts each way the browser fails to connect when every test that ran passed", () => {
  for (const error of [sessionError, iframeError, connectError]) {
    assert.equal(isBrowserStartFailure(error + summary("103 passed (178)")), true);
  }
});

test("ignores terminal colors", () => {
  const colored = `\u001b[31m${sessionError}\u001b[39m\n \u001b[2mTest Files \u001b[22m \u001b[1m\u001b[32m103 passed\u001b[39m\u001b[22m\u001b[90m (178)\u001b[39m`;
  assert.equal(isBrowserStartFailure(colored), true);
});

test("rejects a run with a failed test", () => {
  const failed =
    " FAIL  browser (chromium)  src/a.browser.test.tsx > does a thing\nAssertionError: expected 1 to be 2\n";
  assert.equal(isBrowserStartFailure(failed + summary("1 failed | 177 passed (178)")), false);
  assert.equal(
    isBrowserStartFailure(sessionError + failed + summary("1 failed | 102 passed (178)")),
    false,
  );
  assert.equal(
    isBrowserStartFailure(
      sessionError +
        "\n      Tests  1 failed | 1311 passed (1312)\n Test Files  103 passed (178)\n",
    ),
    false,
  );
});

test("rejects an unhandled error that is not a start error", () => {
  const other = unhandled("Error: Something else threw after the test ended");
  assert.equal(isBrowserStartFailure(other + summary("178 passed (178)")), false);
  assert.equal(isBrowserStartFailure(sessionError + other.replace("Unhandled Errors", "")), false);
});

test("rejects a run that passed or never reported", () => {
  assert.equal(isBrowserStartFailure(summary("178 passed (178)").replace("1 error", "")), false);
  assert.equal(isBrowserStartFailure(sessionError), false);
  assert.equal(isBrowserStartFailure(""), false);
});

test("exits 0 for a start failure and 1 for anything else", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-start-failure-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "output.log");

  fs.writeFileSync(log, connectError + summary("106 passed (179)"));
  assert.doesNotThrow(() => execFileSync(process.execPath, [script, log]));

  fs.writeFileSync(log, " FAIL  a\n" + summary("1 failed | 177 passed (178)"));
  const rejected = spawnSync(process.execPath, [script, log]);
  assert.equal(rejected.status, 1);

  assert.equal(spawnSync(process.execPath, [script]).status, 2);
});
