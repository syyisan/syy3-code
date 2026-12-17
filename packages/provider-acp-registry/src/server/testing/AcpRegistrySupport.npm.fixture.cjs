// A fake npm that keeps its global prefix in the folders real npm uses on the host.
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const env = process.env;
// oxlint-disable-next-line t3code/no-global-process-runtime -- A fake tool has no Effect runtime.
const windows = process.platform === "win32";
fs.appendFileSync(env.FAKE_NPM_LOG, `${args.join(" ")}\n`);
const prefix = env.npm_config_prefix || env.FAKE_NPM_PREFIX;
const globalRoot = windows ? path.join(prefix, "node_modules") : `${prefix}/lib/node_modules`;

if (args[0] === "root" && args[1] === "--global") {
  console.log(globalRoot);
} else if (args[0] === "prefix" && args[1] === "--global") {
  console.log(prefix);
} else if (args[0] === "install" && args[1] === "--global") {
  const failureLines = Number(env.FAKE_NPM_INSTALL_FAILURE_LINES || 0);
  if (failureLines > 0) {
    process.stderr.write("npm notice resolving example dependency\n".repeat(failureLines));
    process.stderr.write("npm error see the complete log for details\n");
    process.exitCode = 1;
  } else {
    const packageRoot = path.join(globalRoot, "@example", "acp");
    const binDirectory = windows ? prefix : path.join(prefix, "bin");
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.mkdirSync(binDirectory, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, "package.json"), env.FAKE_NPM_MANIFEST);
    if (env.npm_config_bin_links !== "false") {
      const executable = path.join(binDirectory, windows ? "example-agent.cmd" : "example-agent");
      fs.writeFileSync(executable, windows ? "@echo off\r\n" : "#!/bin/sh\n");
      fs.chmodSync(executable, 0o755);
    }
  }
} else {
  process.exitCode = 64;
}
