// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// Windows runner temp paths use 8.3 names, and macOS puts them behind the /var symlink.
// Git, SQLite and child processes report the real path, so equality checks need it from the start.
try {
  const given = NodeOS.tmpdir();
  const real = NodeFS.realpathSync.native(given);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
  if (process.platform === "win32") {
    process.env.TEMP = real;
    process.env.TMP = real;
  } else if (real !== given) {
    process.env.TMPDIR = real;
  }
} catch {}
