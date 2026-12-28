// @effect-diagnostics nodeBuiltinImport:off -- the commands and what they leave behind are real processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as LaunchedChild from "../process/launchedChild.ts";
import { spawnStdioCommand } from "./StdioCommand.ts";
import { connectStdio, makeStdioRoute } from "./StdioMcp.ts";

const platform = HostProcess.Platform.defaultValue();
const scopeArgs = ["--user", "--scope", "--quiet", "--collect", "--property=Delegate=yes"];
const canMakeScopes =
  platform === "linux" &&
  NodeChildProcess.spawnSync("systemd-run", [...scopeArgs, "--", "true"]).status === 0;
const post = (method: string, id = 1) =>
  new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }));

const soon = <A>(wait: Promise<A>) => Effect.promise(() => wait).pipe(Effect.timeout("10 seconds"));

/** A folder whose FIFO stays open while anything a command started still runs. */
const makeFixture = Effect.gen(function* () {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stdio-command-"));
  const fifo = NodePath.join(dir, "alive");
  NodeChildProcess.execFileSync("mkfifo", [fifo]);
  const alive = NodeFS.createReadStream(fifo);
  const started = new Promise<void>((resolve) => alive.once("open", () => resolve()));
  const stopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
  alive.resume();
  const pids: Array<number> = [];
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      for (const pid of pids) {
        try {
          signalProcessGroup(pid, "SIGKILL");
        } catch {}
      }
      // The stream's open waits for a writer, and fails if the folder goes first.
      const { O_RDWR, O_NONBLOCK } = NodeFS.constants;
      const writer = NodeFS.openSync(fifo, O_RDWR | O_NONBLOCK);
      await started;
      NodeFS.closeSync(writer);
      alive.destroy();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
  );
  const start = (script: string, spawn?: LaunchedChild.Spawn) => {
    const child = spawnStdioCommand(
      { command: "/bin/sh", args: ["-c", script], shell: false, cwd: dir, env: process.env },
      { platform, spawn },
    );
    child.once("spawn", () => child.pid !== undefined && pids.push(child.pid));
    return child;
  };
  return { dir, pids, start, started, stopped };
});

const answer = `printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{}}}'`;
/** Answers the handshake, then runs on with a helper after its stdin closes. */
const stubborn = `trap '' INT TERM
(trap '' INT TERM; exec sleep 600 > alive) &
read -r line
${answer}
exec sleep 600 > alive`;

describe.skipIf(platform === "win32")("MCP command process", () => {
  it.live("stops a command and its helper that ignore EOF, SIGINT and SIGTERM", () =>
    Effect.gen(function* () {
      const { start, started, stopped } = yield* makeFixture;
      const connection = connectStdio(start(stubborn), () => {});
      yield* Effect.promise(() => connection.initialize({ method: "initialize", id: 1 }));
      yield* soon(started);
      connection.close();
      yield* soon(stopped);
    }).pipe(Effect.scoped),
  );

  it.live("stops them when the server that started them goes away", () =>
    Effect.gen(function* () {
      const { start, started, stopped } = yield* makeFixture;
      const child = start(stubborn);
      yield* soon(started);
      // A dying server's descriptors close; the kernel would do this for it.
      for (const pipe of child.stdio) pipe?.destroy();
      yield* soon(stopped);
    }).pipe(Effect.scoped),
  );

  it.live("waits no longer than a command that ends on its own", () =>
    Effect.gen(function* () {
      const { start } = yield* makeFixture;
      const connection = connectStdio(start(`read -r line; ${answer}; cat`), () => {});
      yield* Effect.promise(() => connection.initialize({ method: "initialize", id: 1 }));
      connection.close();
      // The kill comes after 2 s, so an earlier end is the watcher's.
      yield* Effect.promise(() => connection.stopped).pipe(Effect.timeout("1500 millis"));
    }).pipe(Effect.scoped),
  );

  it.live("gives up waiting for a command whose exit never arrives", () =>
    Effect.gen(function* () {
      const { start, started } = yield* makeFixture;
      const child = start(stubborn);
      const connection = connectStdio(child, () => {});
      yield* soon(started);
      child.removeAllListeners("exit");
      connection.close();
      yield* Effect.promise(() => connection.stopped).pipe(Effect.timeout("4 seconds"));
    }).pipe(Effect.scoped),
  );

  it.live("stops the helper of a command that exits by itself", () =>
    Effect.gen(function* () {
      const { start, started, stopped } = yield* makeFixture;
      connectStdio(start("sleep 600 > alive &\nread -r line"), () => {}).send({ method: "go" });
      yield* soon(started);
      yield* soon(stopped);
    }).pipe(Effect.scoped),
  );

  it.live("stops them through the server's process launcher too", () =>
    Effect.gen(function* () {
      const { start, started, stopped } = yield* makeFixture;
      const spawn = LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner);
      const connection = connectStdio(start(stubborn, spawn), () => {});
      yield* Effect.promise(() => connection.initialize({ method: "initialize", id: 1 }));
      yield* soon(started);
      connection.close();
      yield* soon(stopped);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("leaves nothing of a command that never answers, and starts one for many calls", () =>
    Effect.gen(function* () {
      const { start, started, stopped } = yield* makeFixture;
      let starts = 0;
      const route = yield* makeStdioRoute(
        { name: "files", transport: { type: "stdio", command: "files", args: [], env: [] } },
        (push) => {
          starts++;
          return connectStdio(start("exec sleep 600 > alive"), push);
        },
        { stateless: false, handshake: { capabilities: {} }, pages: {} },
        () => "session",
        Effect.void,
        1_000,
      );
      yield* route.handle("POST", undefined, post("initialize"));
      assert.strictEqual(starts, 0);
      const replies = yield* Effect.forEach(
        [2, 3, 4],
        (id) => route.handle("POST", "session", post("tools/call", id)),
        { concurrency: "unbounded" },
      );
      yield* soon(started);
      for (const reply of replies) {
        const text = yield* Effect.promise(() => HttpServerResponse.toWeb(reply).text());
        assert.include(text, "failed to start or timed out");
      }
      assert.strictEqual(starts, 1);
      assert.isTrue(route.failed());
      yield* soon(stopped);
    }).pipe(Effect.scoped),
  );

  it.live("stops a command still starting when its route closes", () =>
    Effect.gen(function* () {
      const { pids, start, started, stopped } = yield* makeFixture;
      const route = yield* makeStdioRoute(
        { name: "files", transport: { type: "stdio", command: "files", args: [], env: [] } },
        (push) => connectStdio(start("exec sleep 600 > alive"), push),
        undefined,
        () => "session",
        Effect.void,
      );
      const opening = yield* route
        .handle("POST", undefined, post("initialize"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* soon(started);
      yield* Effect.promise(route.close);
      // Closing waits for the group, so a caller can remove the folder next.
      for (const pid of pids) assert.throws(() => signalProcessGroup(pid, 0));
      yield* soon(stopped);
      yield* Fiber.await(opening);
      assert.strictEqual((yield* route.handle("POST", undefined, post("initialize"))).status, 404);
    }).pipe(Effect.scoped),
  );

  it.live("fails a command whose folder is missing, without its error text", () =>
    Effect.gen(function* () {
      const { dir } = yield* makeFixture;
      const child = spawnStdioCommand(
        {
          command: "/bin/sh",
          args: [],
          shell: false,
          cwd: NodePath.join(dir, "missing"),
          env: process.env,
        },
        { platform },
      );
      const connection = connectStdio(child, () => {});
      const failed = yield* Effect.promise(() =>
        connection.initialize({ method: "initialize", id: 1 }).then(
          () => undefined,
          (error: Error) => error.message,
        ),
      );
      assert.strictEqual(failed, "MCP server stopped");
    }).pipe(Effect.scoped),
  );

  it.live.skipIf(platform !== "linux")(
    "reports a command outside its agent's scope, and runs it",
    () =>
      Effect.gen(function* () {
        const { dir } = yield* makeFixture;
        const unscoped = Promise.withResolvers<number>();
        const child = spawnStdioCommand(
          {
            command: "/bin/sh",
            args: ["-c", `read -r line; ${answer}`],
            shell: false,
            cwd: dir,
            env: process.env,
          },
          {
            platform,
            scope: { unit: "t3code-missing.scope", agentPid: process.pid },
            onUnscoped: unscoped.resolve,
          },
        );
        const connection = connectStdio(child, () => {});
        yield* Effect.promise(() => connection.initialize({ method: "initialize", id: 1 }));
        assert.strictEqual(yield* Effect.promise(() => unscoped.promise), child.pid);
        connection.close();
      }).pipe(Effect.scoped),
  );

  it.live("reads a long answer in pieces, and skips what a server logs to stdout", () =>
    Effect.gen(function* () {
      const { start } = yield* makeFixture;
      const text = "\u00e9".repeat(200_000);
      const connection = connectStdio(
        start(`read -r line
echo 'Listening...'
printf '%s' '{"id":1,"result":{"text":"'
i=0; while [ $i -lt 20 ]; do printf '%s' '${text.slice(0, 10_000)}'; i=$((i+1)); done
printf '%s\\n' '"}}'
read -r line; echo '{"id":2,"result":"not an object"}'
read -r line`),
        () => {},
      );
      const reply = yield* Effect.promise(() => connection.ask({ method: "tools/call", id: 1 }));
      assert.deepEqual(reply.result, { text });
      // An answer nobody can read still ends its request.
      const broken = yield* Effect.promise(() => connection.ask({ method: "tools/call", id: 2 }));
      assert.include(JSON.stringify(broken.error), "invalid response");
      connection.close();
      yield* soon(connection.stopped);
    }).pipe(Effect.scoped),
  );

  it.live("stops a command whose answer never ends, and fails what waits on it", () =>
    Effect.gen(function* () {
      const { start, started, stopped } = yield* makeFixture;
      const connection = connectStdio(
        start(`sleep 600 > alive &
read -r line
while :; do printf '%s' xxxxxxxxxxxxxxxx; done`),
        () => {},
        1_000_000,
      );
      yield* soon(started);
      const failed = yield* Effect.promise(() =>
        connection.ask({ method: "tools/call", id: 1 }).then(
          () => undefined,
          (error: Error) => error.message,
        ),
      );
      assert.strictEqual(failed, "MCP server stopped");
      yield* soon(connection.stopped);
      yield* soon(stopped);
    }).pipe(Effect.scoped),
  );

  it.live.skipIf(!canMakeScopes)("stops a helper that left for its own session, in a scope", () =>
    Effect.gen(function* () {
      const unit = `t3code-test-${process.pid}.scope`;
      const agent = NodeChildProcess.spawn(
        "systemd-run",
        [...scopeArgs, `--unit=${unit}`, "--", "sh", "-c", "echo ready; exec cat"],
        { stdio: ["pipe", "pipe", "ignore"] },
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => agent.kill("SIGKILL")));
      yield* Effect.promise(() => new Promise((resolve) => agent.stdout.once("data", resolve)));
      // T3 stops the command, or dies and leaves that to the command's own watcher.
      for (const end of ["close", "crash"]) {
        const { dir, started, stopped } = yield* makeFixture;
        const child = spawnStdioCommand(
          {
            command: "/bin/sh",
            args: ["-c", `setsid sh -c 'exec sleep 600 > alive' &\nread -r line; ${answer}; cat`],
            shell: false,
            cwd: dir,
            env: process.env,
          },
          {
            platform,
            scope: { unit, agentPid: agent.pid },
            onUnscoped: () => assert.fail("not in the scope"),
          },
        );
        if (end === "close") {
          const connection = connectStdio(child, () => {});
          yield* Effect.promise(() => connection.initialize({ method: "initialize", id: 1 }));
          yield* soon(started);
          connection.close();
          yield* soon(connection.stopped);
        } else {
          yield* soon(started);
          for (const pipe of child.stdio) pipe?.destroy();
        }
        yield* soon(stopped);
        assert.isNull(agent.exitCode, "the agent's own process keeps running");
      }
      const { dir } = yield* makeFixture;
      const polite = connectStdio(
        spawnStdioCommand(
          {
            command: "/bin/sh",
            args: ["-c", `read -r line; ${answer}; cat`],
            shell: false,
            cwd: dir,
            env: process.env,
          },
          { platform, scope: { unit, agentPid: agent.pid } },
        ),
        () => {},
      );
      yield* Effect.promise(() => polite.initialize({ method: "initialize", id: 1 }));
      polite.close();
      yield* Effect.promise(() => polite.stopped).pipe(Effect.timeout("1500 millis"));
    }).pipe(Effect.scoped),
  );
});
