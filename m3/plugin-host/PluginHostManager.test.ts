// @effect-diagnostics nodeBuiltinImport:off -- tests create temporary ~/.m3/plugins fixtures and spawn a local Node sidecar server.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it, vi } from "vitest";

import {
  createBridgeEvent,
  createBridgeResponse,
  isM3BridgeCommandMessage,
  isM3BridgeEventMessage,
  M3_PLUGIN_BRIDGE_VERSION,
} from "./bridgeProtocol.ts";
import * as HostProcess from "../../packages/shared/src/HostProcess.ts";
import { validatePluginManifest } from "./manifest.ts";
import {
  locatePluginAsset,
  PluginHostManager,
  withoutUrlCredentials,
} from "./server/PluginHostManager.ts";

describe("m3/plugin-host", () => {
  it("validates static and sidecar plugin.json manifests and rejects path traversal", () => {
    const validStatic = validatePluginManifest({
      id: "prompt-dashboard",
      name: "Prompt Dashboard",
      version: "1.0.0",
      runtime: { type: "static", entry: "index.html" },
      slots: ["sidebar-tab", "modal"],
      subscriptions: ["thread:updated", "agent:spawned"],
    });
    assert.strictEqual(validStatic.ok, true);
    if (validStatic.ok) {
      assert.strictEqual(validStatic.manifest.id, "prompt-dashboard");
      assert.deepStrictEqual(validStatic.manifest.slots, ["sidebar-tab", "modal"]);
      assert.strictEqual(validStatic.manifest.runtime.type, "static");
    }

    const badTraversal = validatePluginManifest({
      id: "evil",
      runtime: { type: "static", entry: "../../etc/passwd" },
    });
    assert.strictEqual(badTraversal.ok, false);

    const validSidecar = validatePluginManifest({
      id: "vikunja-sync",
      name: "Vikunja Sync",
      version: "0.2.0",
      runtime: { type: "sidecar", command: "node", args: ["server.mjs"], healthPath: "/health" },
      slots: ["right-panel"],
      subscriptions: ["thread:updated"],
    });
    assert.strictEqual(validSidecar.ok, true);
  });

  it("validates versioned Event Bridge commands and events", () => {
    const evt = createBridgeEvent("agent:spawned", { agentId: "a1" });
    assert.strictEqual(isM3BridgeEventMessage(evt), true);
    assert.strictEqual(evt.version, M3_PLUGIN_BRIDGE_VERSION);

    assert.strictEqual(
      isM3BridgeCommandMessage({
        version: 1,
        type: "m3:command",
        id: "cmd_1",
        pluginId: "vikunja-sync",
        command: "thread:create",
        payload: { title: "Fix bug" },
      }),
      true,
    );
    assert.strictEqual(
      isM3BridgeCommandMessage({
        version: 99,
        type: "m3:command",
        id: "cmd_1",
        pluginId: "vikunja-sync",
        command: "thread:create",
      }),
      false,
    );

    const res = createBridgeResponse("cmd_1", { ok: true, result: { threadId: "t1" } });
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.result, { threadId: "t1" });
  });

  it("discovers static & sidecar plugins in ~/.m3/plugins, spawns sidecar on dynamic port, and blocks path traversal", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "m3-plugin-host-test-"));
    const manager = new PluginHostManager({
      m3HomeDir: tmpDir,
      platform: HostProcess.Platform.defaultValue(),
    });
    try {
      // 1. Static HTML/JS plugin
      const staticDir = NodePath.join(tmpDir, "plugins", "dashboard");
      await NodeFSP.mkdir(staticDir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(staticDir, "plugin.json"),
        JSON.stringify({
          id: "dashboard",
          name: "Prompt Dashboard",
          version: "1.0.0",
          runtime: { type: "static", entry: "index.html" },
          slots: ["sidebar-tab"],
          subscriptions: ["thread:updated"],
        }),
      );
      await NodeFSP.writeFile(NodePath.join(staticDir, "index.html"), "<h1>M3 Dashboard</h1>");

      // 2. Sidecar Node HTTP server plugin
      const sidecarDir = NodePath.join(tmpDir, "plugins", "sidecar-demo");
      await NodeFSP.mkdir(sidecarDir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(sidecarDir, "plugin.json"),
        JSON.stringify({
          id: "sidecar-demo",
          name: "Sidecar Demo",
          version: "0.1.0",
          runtime: {
            type: "sidecar",
            command: process.execPath,
            args: ["server.mjs"],
            healthPath: "/health",
          },
          slots: ["right-panel"],
          subscriptions: ["agent:spawned"],
        }),
      );
      await NodeFSP.writeFile(
        NodePath.join(sidecarDir, "server.mjs"),
        `import http from "node:http";
const port = Number(process.env.M3_PLUGIN_PORT || process.env.PORT);
http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, pluginId: process.env.M3_PLUGIN_ID, url: req.url }));
}).listen(port, "127.0.0.1");
`,
      );

      const listed = await manager.list();
      assert.strictEqual(listed.plugins.length, 2);

      const dashboard = listed.plugins.find((p) => p.manifest.id === "dashboard");
      assert.isDefined(dashboard);
      assert.strictEqual(dashboard.status, "active");
      assert.include(dashboard.entryPath ?? "", "index.html?m3_plugin_id=dashboard");

      // Static asset resolution & path traversal defense
      const indexAsset = await manager.resolveStaticAsset("dashboard", "index.html");
      assert.isNotNull(indexAsset);
      assert.strictEqual(new TextDecoder().decode(indexAsset.bytes), "<h1>M3 Dashboard</h1>");

      const traversalAsset = await manager.resolveStaticAsset("dashboard", "../../etc/passwd");
      assert.isNull(traversalAsset);

      // Sidecar spawned on dynamic localhost port and responds
      const sidecar = listed.plugins.find((p) => p.manifest.id === "sidecar-demo");
      assert.isDefined(sidecar);
      assert.strictEqual(sidecar.status, "active");
      assert.isNotNull(sidecar.sidecarPort);

      const healthRes = await fetch(`http://127.0.0.1:${sidecar.sidecarPort}/health`);
      assert.strictEqual(healthRes.status, 200);
      const body = (await healthRes.json()) as { ok: boolean; pluginId: string };
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.pluginId, "sidecar-demo");

      // Disable stops the sidecar cleanly
      const disabled = await manager.setEnabled("sidecar-demo", false);
      assert.strictEqual(disabled.enabled, false);
      assert.strictEqual(disabled.status, "disabled");
      assert.isNull(manager.getSidecarPort("sidecar-demo"));
    } finally {
      await manager.shutdown();
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["another share", "\\\\host\\share\\x"],
    ["another drive", "D:\\x"],
    ["the drive's root", "\\x"],
    ["a folder above", "..\\other\\x"],
    ["a dot folder", "sub\\.config\\x"],
  ])("does not open %s for a Windows plugin", async (_label, relativePath) => {
    const realpath = vi.fn(async (target: string) => target);
    const root = "C:\\plugins\\notes";
    const locate = (name: string) =>
      locatePluginAsset({
        path: NodePath.win32,
        root,
        relativePath: name,
        leadsToForeignShare: () => false,
        realpath,
      });
    assert.isNull(await locate(relativePath));
    assert.strictEqual(realpath.mock.calls.length, 0);
    assert.strictEqual(await locate("sub/x.js"), "C:\\plugins\\notes\\sub\\x.js");
  });

  it("does not open a link onto another share, nor serve a short name of a dot folder", async () => {
    const realpath = vi.fn(async () => "C:\\plugins\\notes\\.config\\x");
    const input = {
      path: NodePath.win32,
      root: "C:\\plugins\\notes",
      relativePath: "CONFIG~1/x",
      realpath,
    };
    assert.isNull(await locatePluginAsset({ ...input, leadsToForeignShare: () => true }));
    assert.strictEqual(realpath.mock.calls.length, 0);
    assert.isNull(await locatePluginAsset({ ...input, leadsToForeignShare: () => false }));
  });

  it("removes secrets from an address and keeps what is needed to reach it", () => {
    assert.strictEqual(
      withoutUrlCredentials("https://user:p@ss@example.test/a.git"),
      "https://example.test/a.git",
    );
    assert.strictEqual(
      withoutUrlCredentials("https://token@example.test/a.git"),
      "https://example.test/a.git",
    );
    assert.strictEqual(
      withoutUrlCredentials("ssh://git:secret@example.test/a.git"),
      "ssh://git@example.test/a.git",
    );
    assert.strictEqual(
      withoutUrlCredentials("C:\\work\\ftp:\\user:secret@example.test\\a"),
      "C:\\work\\ftp:\\example.test\\a",
    );
    for (const plain of [
      "C:\\me@work\\a",
      "git@example.test:a.git",
      "ssh://git@example.test/a.git",
      "https://example.test/@scope/a.git",
    ]) {
      assert.strictEqual(withoutUrlCredentials(plain), plain);
    }
  });

  it("clones with the credentials in the address without saving them", async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "m3-plugins-clone-"));
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const source = NodePath.join(home, "source");
    await NodeFSP.mkdir(source);
    await NodeFSP.writeFile(
      NodePath.join(source, "plugin.json"),
      JSON.stringify({ id: "cloned", name: "Cloned" }),
    );
    git(source, "init", "-q");
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.test",
      "commit",
      "-q",
      "--no-verify",
      "-m",
      "plugin",
    );

    const authorizations = new Set<string | undefined>();
    const server = NodeHttp.createServer((request, response) => {
      authorizations.add(request.headers.authorization);
      if (request.headers.authorization === undefined) {
        response.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
        return;
      }
      const url = new URL(request.url ?? "/", "http://localhost");
      const backend = NodeChildProcess.spawn("git", ["http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: source,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname.replace("/cloned.git", "/.git"),
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
          REMOTE_ADDR: "127.0.0.1",
        },
      });
      request.pipe(backend.stdin);
      const chunks: Array<Buffer> = [];
      backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      backend.on("close", () => {
        const output = Buffer.concat(chunks);
        const end = output.indexOf("\r\n\r\n");
        for (const line of output.subarray(0, end).toString().split("\r\n")) {
          const [name = "", value = ""] = line.split(/: (.*)/s);
          if (name === "Status") response.statusCode = Number.parseInt(value, 10);
          else response.setHeader(name, value);
        }
        response.end(output.subarray(end + 4));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.isObject(address);
    const host = `127.0.0.1:${(address as { readonly port: number }).port}`;
    const manager = new PluginHostManager({
      m3HomeDir: home,
      platform: HostProcess.Platform.defaultValue(),
    });
    try {
      const plugin = await manager.install({ source: `http://user:secret@${host}/cloned.git` });
      assert.include([...authorizations], `Basic ${Buffer.from("user:secret").toString("base64")}`);
      assert.strictEqual(plugin.sourceUrl, `http://${host}/cloned.git`);
      assert.strictEqual(
        git(plugin.rootDir, "remote", "get-url", "origin"),
        `http://${host}/cloned.git`,
      );
      assert.notInclude(await NodeFSP.readFile(manager.statePath, "utf8"), "secret");
      assert.notInclude(
        await NodeFSP.readFile(NodePath.join(plugin.rootDir, ".git", "config"), "utf8"),
        "secret",
      );
    } finally {
      server.close();
      await NodeFSP.rm(home, { recursive: true, force: true });
    }
  });

  // Ends later than asked, as a real server that finishes its work does.
  const SLOW_SIDECAR = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
writeFileSync("../../pids.json", JSON.stringify([process.pid, helper.pid]));
process.on("SIGTERM", () => setTimeout(() => (helper.kill(), process.exit(0)), 300));
http.createServer((_request, response) => response.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");
`;
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const slowSidecar = async () => {
    const home = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "m3-plugins-stop-"));
    const source = NodePath.join(home, "slow");
    await NodeFSP.mkdir(source);
    await NodeFSP.writeFile(
      NodePath.join(source, "plugin.json"),
      JSON.stringify({
        id: "slow",
        name: "Slow",
        runtime: { type: "sidecar", command: process.execPath, args: ["server.mjs"] },
      }),
    );
    await NodeFSP.writeFile(NodePath.join(source, "server.mjs"), SLOW_SIDECAR);
    const manager = new PluginHostManager({
      m3HomeDir: home,
      platform: HostProcess.Platform.defaultValue(),
    });
    const pids = async () =>
      JSON.parse(await NodeFSP.readFile(NodePath.join(home, "pids.json"), "utf8")) as Array<number>;
    return {
      manager,
      pids,
      source,
      rootDir: NodePath.join(home, "plugins", "slow"),
      [Symbol.asyncDispose]: async () => {
        await manager.shutdown();
        await NodeFSP.rm(home, { recursive: true, force: true });
      },
    };
  };

  it("removes a plugin once its sidecar and what it started have ended", async () => {
    await using host = await slowSidecar();
    // Installed again, it starts from a folder that was really removed.
    for (let round = 0; round < 2; round += 1) {
      const installed = await host.manager.install({ source: host.source });
      assert.strictEqual(installed.status, "active");
      const pids = await host.pids();
      assert.deepStrictEqual(pids.map(isAlive), [true, true]);
      assert.isTrue(await host.manager.uninstall("slow"));
      assert.deepStrictEqual(pids.map(isAlive), [false, false]);
      assert.isFalse(NodeFS.existsSync(host.rootDir));
    }
  });

  it("waits for a stop that is already under way, and starts nothing meanwhile", async () => {
    await using host = await slowSidecar();
    await host.manager.install({ source: host.source });
    const pids = await host.pids();
    const stopping = host.manager.stopSidecar("slow");
    const removed = host.manager.uninstall("slow");
    const listed = host.manager.list();
    assert.isTrue(await removed);
    assert.deepStrictEqual(pids.map(isAlive), [false, false]);
    await Promise.all([stopping, listed]);
    assert.isNull(host.manager.getSidecarPort("slow"));
    assert.isFalse(NodeFS.existsSync(host.rootDir));
  });

  it("refuses an address it cannot install from without looking for it on disk", async () => {
    await using host = await slowSidecar();
    for (const source of ["ftp://user:secret@example.test/a", "HTTPS:user:secret@example.test"]) {
      const error = await host.manager.install({ source }).then(
        () => null,
        (cause: unknown) => cause as Error,
      );
      assert.match(error?.message ?? "", /^Use a local path/);
    }
  });
});
