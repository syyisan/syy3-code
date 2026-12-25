// @effect-diagnostics nodeBuiltinImport:off - Real processes stand in for a server and the installer it leaves behind.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it, vi } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";

import type { startWindowsHiddenProcess } from "../process/windowsHiddenProcess.ts";
import { spawnInstaller } from "./installerProcess.ts";

const platform = HostProcess.Platform.defaultValue();

const makeDirectory = Effect.acquireRelease(
  Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-installer-test-"))),
  (path) => Effect.sync(() => NodeFS.rmSync(path, { recursive: true, force: true })),
);

const runNode = (script: string, ...args: ReadonlyArray<string>) =>
  spawnInstaller({
    command: process.execPath,
    args: ["-e", script, ...args],
    shell: false,
    env: {},
  });

it.live("reports an installer's output and exit code, and leaves no files behind", () =>
  Effect.gen(function* () {
    const directory = yield* makeDirectory;
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv("TMPDIR", directory)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const child = yield* runNode(
      `process.stdout.write("half"); setTimeout(() => {
        process.stdout.write(" done"); process.stderr.write("npm error code EACCES");
        process.exitCode = 3; }, 50)`,
    );
    if (platform !== "win32") assert.deepStrictEqual(NodeFS.readdirSync(directory), []);
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout }),
        collectUint8StreamText({ stream: child.stderr }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual(
      [stdout.text, stderr.text, exitCode],
      ["half done", "npm error code EACCES", 3],
    );
  }).pipe(Effect.scoped),
);

it.live("removes only old, empty directories that updates cut off by a quit left behind", () =>
  Effect.gen(function* () {
    const directory = yield* makeDirectory;
    const variable = platform === "win32" ? "TEMP" : "TMPDIR";
    yield* Effect.acquireRelease(
      Effect.sync(() => vi.stubEnv(variable, directory)),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );
    const make = (name: string, file?: string) => {
      const path = NodePath.join(directory, name);
      NodeFS.mkdirSync(path);
      if (file !== undefined) NodeFS.writeFileSync(NodePath.join(path, file), "");
      return path;
    };
    for (const path of [
      make("t3-provider-update-empty1"),
      make("t3-provider-update-inUse1", "stdout"),
      make("another-app-empty1"),
    ]) {
      NodeFS.utimesSync(path, 0, 0);
    }
    // Another server made this one a moment ago and has not opened its files yet.
    make("t3-provider-update-fresh1");
    yield* Effect.scoped(runNode("").pipe(Effect.flatMap((child) => child.exitCode)));
    const left = NodeFS.readdirSync(directory);
    assert.notInclude(left, "t3-provider-update-empty1");
    assert.includeMembers(left, [
      "another-app-empty1",
      "t3-provider-update-fresh1",
      "t3-provider-update-inUse1",
    ]);
  }).pipe(Effect.scoped),
);

it.live("gives the installer no stdin, so one that reads it cannot wait forever", () =>
  Effect.gen(function* () {
    const child = yield* runNode(
      `process.stdin.on("end", () => process.exit(4)); process.stdin.resume();`,
    );
    assert.strictEqual(yield* child.exitCode, 4);
  }).pipe(Effect.scoped),
);

it.live("fails when the installer cannot start or is ended by a signal", () =>
  Effect.gen(function* () {
    const missing = yield* spawnInstaller({
      command: "/nonexistent/t3-installer",
      args: [],
      shell: false,
      env: {},
    }).pipe(Effect.flip);
    assert.include(missing.message, "ENOENT");
    if (platform === "win32") return;
    const killed = yield* runNode(`process.kill(process.pid, "SIGKILL")`);
    assert.include((yield* Effect.flip(killed.exitCode)).message, "SIGKILL");
  }).pipe(Effect.scoped),
);

it.live("lets an installer that keeps printing finish after its server is gone", () =>
  Effect.gen(function* () {
    const reported = yield* Deferred.make<string>();
    // The installer stays connected, so its end is seen whether it finishes or dies.
    const listener = yield* Effect.acquireRelease(
      Effect.callback<NodeNet.Server>((resume) => {
        const server = NodeNet.createServer((socket) => {
          let text = "";
          socket.on("data", (chunk) => (text += String(chunk)));
          socket.on("error", () => {});
          socket.on("close", () => Deferred.doneUnsafe(reported, Effect.succeed(text)));
        }).listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) => Effect.sync(() => server.close()),
    );
    const { port } = listener.address() as NodeNet.AddressInfo;
    // Prints only once its server has exited, as npm does with a late warning.
    const installer = `const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      const socket = require("node:net").connect(Number(process.argv[2]), "127.0.0.1");
      const wait = setInterval(() => {
        if (alive(Number(process.argv[1]))) return;
        clearInterval(wait);
        process.stdout.write("updated"); process.stderr.write("npm warn deprecated");
        setTimeout(() => { process.stdout.write("done"); socket.end("finished"); }, 100);
      }, 20);`;
    const server = `import * as Effect from "effect/Effect";
      import { spawnInstaller } from ${JSON.stringify(new URL("./installerProcess.ts", import.meta.url).href)};
      await Effect.runPromise(Effect.scoped(Effect.andThen(spawnInstaller({
        command: process.execPath,
        args: ["-e", ${JSON.stringify(installer)}, String(process.pid), "${port}"],
        shell: false, env: {},
      }), Effect.sync(() => process.exit(0)))));`;
    const run = yield* Effect.callback<{ readonly code: number; readonly stderr: string }>(
      (resume) => {
        NodeChildProcess.execFile(
          process.execPath,
          ["--input-type=module", "-e", server],
          { cwd: import.meta.dirname },
          (error, _stdout, stderr) => resume(Effect.succeed({ code: error ? 1 : 0, stderr })),
        );
      },
    );
    assert.strictEqual(run.code, 0, run.stderr);
    assert.strictEqual(yield* Deferred.await(reported), "finished");
  }).pipe(Effect.scoped),
);

it.live.each([
  {
    name: "a program",
    input: { command: "C:\\node\\node.exe", args: ["C:\\npm cli.js", "install"], shell: false },
    file: "C:\\node\\node.exe",
    commandLine: '"C:\\npm cli.js" install',
  },
  {
    name: "a batch file",
    input: { command: '"C:\\a b\\npm.cmd" ^"install^"', args: [], shell: true },
    file: "C:\\Windows\\System32\\cmd.exe",
    commandLine: '/d /s /c ""C:\\a b\\npm.cmd" ^"install^""',
  },
])("starts $name on Windows with a hidden console, outside the server's job", (testCase) =>
  Effect.gen(function* () {
    let started: Parameters<typeof startWindowsHiddenProcess>[0] | undefined;
    let polls = 0;
    const child = yield* spawnInstaller(
      { ...testCase.input, env: { SystemRoot: "C:\\Windows" } },
      () => assert.fail("Node's spawn opens a console window or ends with the server"),
      (command) => {
        started = command;
        NodeFS.writeFileSync(command.stdout, "added 1 package");
        return { pid: 42, poll: () => (++polls < 3 ? undefined : 5) };
      },
    );
    const [stdout, exitCode] = yield* Effect.all(
      [collectUint8StreamText({ stream: child.stdout }), child.exitCode],
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual([child.pid, stdout.text, exitCode], [42, "added 1 package", 5]);
    assert.deepInclude(started, { file: testCase.file, commandLine: testCase.commandLine });
  }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
);

it.live("falls back to Node's spawn, still without a window, when the hidden start fails", () =>
  Effect.gen(function* () {
    let options: NodeChildProcess.SpawnOptions | undefined;
    const child = yield* spawnInstaller(
      { command: process.execPath, args: ["-e", ""], shell: false, env: {} },
      (command, args, given) => {
        options = given;
        return NodeChildProcess.spawn(command, args, given);
      },
      () => {
        throw new Error("no kernel32");
      },
    );
    assert.strictEqual(yield* child.exitCode, 0);
    assert.deepInclude(options, { detached: false, windowsHide: true });
  }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
);
