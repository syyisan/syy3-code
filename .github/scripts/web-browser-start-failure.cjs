// Tells a web test run that lost its browser connection from one that failed a test.
// Chromium on a Windows runner sometimes fails to open a loopback connection (`connect failed: 10055`).
// Vitest's browser client does not retry the first one, so the run ends with one of three errors
// after 60 s while every test that ran has passed. windows-pr-tests.yml reruns the shard once for those.
const fs = require("node:fs");

const START_ERRORS = [
  /Failed to connect to the browser session "[^"]*"/g,
  /The iframe "[^"]*" did not become ready within \d+ms/g,
  /Cannot connect to the server in \d+ seconds/g,
];

/**
 * True only when the run's sole problem is a browser that did not connect: no test failed, and
 * every unhandled error is one of the start errors above.
 */
function isBrowserStartFailure(output) {
  const text = output.replace(/\u001b\[[0-9;]*m/g, "");
  if (!/^\s*Test Files\s/m.test(text)) return false;
  if (/^\s*(Test Files|Tests)\s.*\bfailed\b/m.test(text)) return false;
  const unhandled = text.match(/Unhandled Error(?!s)/g)?.length ?? 0;
  const startErrors = START_ERRORS.reduce(
    (sum, pattern) => sum + (text.match(pattern)?.length ?? 0),
    0,
  );
  return unhandled > 0 && unhandled === startErrors;
}

module.exports = { isBrowserStartFailure };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node web-browser-start-failure.cjs <test-output-file>");
    process.exit(2);
  }
  process.exit(isBrowserStartFailure(fs.readFileSync(file, "utf8")) ? 0 : 1);
}
