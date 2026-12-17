// A fake uv that installs fast-agent under its tool bin directory.
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const env = process.env;
// oxlint-disable-next-line t3code/no-global-process-runtime -- A fake tool has no Effect runtime.
const windows = process.platform === "win32";
fs.appendFileSync(env.FAKE_UV_LOG, `${args.join(" ")}\n`);
const toolBin = env.UV_TOOL_BIN_DIR || env.FAKE_UV_BIN;
const executable = path.join(toolBin, windows ? "fast-agent.cmd" : "fast-agent");
fs.appendFileSync(
  env.FAKE_UV_LOG,
  `tool-dir=${env.UV_TOOL_DIR || ""} bin-dir=${env.UV_TOOL_BIN_DIR || ""}\n`,
);

if (args[0] === "tool" && args[1] === "dir" && args[2] === "--bin") {
  console.log(toolBin);
} else if (args[0] === "tool" && args[1] === "list") {
  if (fs.existsSync(executable)) console.log("fast-agent-acp v0.10.1\n- fast-agent");
} else if (args[0] === "tool" && args[1] === "install" && args[2] === "--force") {
  fs.mkdirSync(toolBin, { recursive: true });
  fs.writeFileSync(executable, windows ? "@echo off\r\n" : "#!/bin/sh\n");
  fs.chmodSync(executable, 0o755);
} else {
  process.exitCode = 64;
}
