// @effect-diagnostics nodeBuiltinImport:off - drives the worker the way the blocked main process does.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";

const LIST_DONE = Buffer.from(Uint32Array.from([3, 12 << 16]).buffer);
const OUTPUT = Buffer.concat([
  Buffer.from(Uint32Array.from([10]).buffer),
  Buffer.from("wl_output\0"),
]);

/** Answers with `globals`, or drops the connection when there are none to give. */
async function startUnder(globals: ReadonlyArray<Buffer> | null, dropFirst = false) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wayland-output-"));
  const compositor = NodeNet.createServer((client) => {
    client.on("error", () => undefined);
    client.once("data", () => {
      if (globals === null || dropFirst) {
        dropFirst = false;
        client.destroy();
      } else client.write(Buffer.concat([...globals, LIST_DONE]));
    });
  });
  try {
    await new Promise<void>((resolve) =>
      compositor.listen(NodePath.join(directory, "wayland-0"), resolve),
    );
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        "-e",
        `const { Worker } = require("node:worker_threads");
new Worker(process.argv[1], { workerData: { args: [], canRestart: false } });`,
        NodePath.join(import.meta.dirname, "DesktopWaylandOutputWorker.ts"),
      ],
      {
        env: { ...process.env, XDG_RUNTIME_DIR: directory, WAYLAND_DISPLAY: "wayland-0" },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const signal = await new Promise((resolve) =>
      child.once("close", (_code, closed) => resolve(closed)),
    );
    return { signal, problem: /cannot start on Wayland: ([^.]+)\./.exec(stderr)?.[1] };
  } finally {
    compositor.close();
    await NodeFSP.rm(directory, { recursive: true });
  }
}

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "stops a start that Wayland blocks only without a display or a working connection",
  async () => {
    const [connected, disconnected, dropped, recovered] = await Promise.all([
      startUnder([OUTPUT]),
      startUnder([]),
      startUnder(null),
      startUnder([OUTPUT], true),
    ]);
    expect(connected).toEqual({ signal: null, problem: undefined });
    expect(disconnected).toEqual({ signal: "SIGKILL", problem: "no display is connected" });
    expect(dropped).toEqual({ signal: "SIGKILL", problem: "the display connection failed" });
    expect(recovered).toEqual({ signal: null, problem: undefined });
  },
);
