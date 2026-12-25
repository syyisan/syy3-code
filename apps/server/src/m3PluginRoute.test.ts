// @effect-diagnostics nodeBuiltinImport:off -- the fixtures are plugin folders on disk, one with a Node sidecar.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationOperateScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  EnvironmentHttpApi,
  type EnvironmentPluginList,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import { HttpRouter } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { afterEach, expect, it, vi } from "vite-plus/test";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { layerAuthenticatedAuth } from "./auth/http.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerHttp from "./http.ts";
import * as M3PluginRoute from "./m3PluginRoute.ts";

class PluginsTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.plugins) {}

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).toReversed()) await dispose();
});

const SIDECAR = `
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
appendFileSync("starts.txt", "started\\n");
createServer((request, response) => {
  if (request.url === "/stop") process.exit(1);
  const redirect = new URL(request.url, "http://localhost").searchParams.get("redirect");
  if (redirect !== null) return response.writeHead(302, { location: redirect }).end();
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ method: request.method, url: request.url, headers: request.headers, body }));
  });
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

const fixture = async () => {
  const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "m3-plugin-route-"));
  disposers.push(() => NodeFSP.rm(baseDir, { recursive: true, force: true }));
  await NodeFSP.writeFile(NodePath.join(baseDir, "host-secret.txt"), "host secret");
  const writePlugin = async (id: string, files: Readonly<Record<string, string>>) => {
    const root = NodePath.join(baseDir, "plugins", id);
    await NodeFSP.mkdir(root, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await NodeFSP.writeFile(NodePath.join(root, name), content);
    }
    return root;
  };
  const notes = await writePlugin("notes", {
    "plugin.json": JSON.stringify({ id: "notes", name: "Notes" }),
    "index.html": "<h1>notes</h1>",
  });
  await NodeFSP.symlink(
    NodePath.join(baseDir, "host-secret.txt"),
    NodePath.join(notes, "linked.txt"),
  );
  await NodeFSP.mkdir(NodePath.join(notes, "node_modules", ".store"), { recursive: true });
  await NodeFSP.writeFile(NodePath.join(notes, "node_modules", ".store", "a.js"), "hidden");
  await NodeFSP.writeFile(NodePath.join(notes, ".settings"), "hidden");
  await NodeFSP.symlink(NodePath.join(notes, ".settings"), NodePath.join(notes, "alias.txt"));
  const tool = await writePlugin("tool", {
    "plugin.json": JSON.stringify({
      id: "tool",
      name: "Tool",
      runtime: {
        type: "sidecar",
        command: process.execPath,
        args: ["server.mjs"],
        env: { API_KEY: "plugin-env-secret" },
      },
    }),
    "server.mjs": SIDECAR,
  });

  const client = {
    sessionId: AuthSessionId.make("session-1"),
    scopes: [AuthEnvironmentMaintainScope] as ReadonlyArray<AuthEnvironmentScope> | null,
  };
  const revoked = new Set<string>();
  const routes = Layer.merge(
    HttpApiBuilder.layer(PluginsTestApi).pipe(
      Layer.provide(M3PluginRoute.layerHttpApi),
      Layer.provide(layerAuthenticatedAuth),
    ),
    M3PluginRoute.routeLayer,
  ).pipe(
    Layer.provide(M3PluginRoute.layer),
    Layer.provide(ServerHttp.layerBrowserApiCors),
    Layer.provideMerge(
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: () =>
          Effect.suspend(() =>
            client.scopes === null
              ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
              : Effect.succeed({
                  sessionId: client.sessionId,
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: client.scopes,
                }),
          ),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "t3_session",
        legacyCookieName: undefined,
        verifyActive: (sessionId) =>
          revoked.has(sessionId)
            ? Effect.fail(new SessionStore.UnknownSessionTokenError({ sessionId }))
            : Effect.void,
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(HttpPlatform.layer),
    Layer.provideMerge(Etag.layerWeak),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const { handler, dispose } = HttpRouter.toWebHandler(
    routes.pipe(Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer))),
    { disableLogger: true },
  );
  disposers.push(dispose);

  const request = (path: string, init?: RequestInit) =>
    handler(new Request(`http://t3.test${path}`, init));
  const post = (action: string, body: unknown = {}) =>
    request(`/api/m3-plugins/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const list = async () =>
    (await (await request("/api/m3-plugins")).json()) as EnvironmentPluginList;
  const entryUrl = async (id: string) =>
    (await list()).plugins.find((plugin) => plugin.manifest.id === id)?.entryUrl ?? null;
  return { baseDir, client, entryUrl, list, post, request, revoked, spans, tool };
};

it.each([
  ["without credentials", null, 401],
  ["without the maintain scope", [AuthOrchestrationOperateScope], 403],
] as const)("refuses every management call %s", async (_label, scopes, status) => {
  const host = await fixture();
  host.client.scopes = scopes;
  const responses = await Promise.all([
    host.request("/api/m3-plugins"),
    host.post("install", { source: "https://example.test/plugin.git" }),
    host.post("toggle", { pluginId: "notes", enabled: false }),
    host.post("uninstall", { pluginId: "notes" }),
    host.post("reload"),
  ]);
  expect(responses.map((response) => response.status)).toEqual([
    status,
    status,
    status,
    status,
    status,
  ]);
  host.client.scopes = [AuthEnvironmentMaintainScope];
  expect(await host.entryUrl("notes")).not.toBeNull();
});

it("installs, turns off and removes a plugin, and says why an install failed", async () => {
  const host = await fixture();
  const source = NodePath.join(host.baseDir, "source");
  await NodeFSP.mkdir(source);
  await NodeFSP.writeFile(
    NodePath.join(source, "plugin.json"),
    JSON.stringify({ id: "source", name: "Source" }),
  );
  expect((await host.post("install", { source })).status).toBe(200);
  expect(await host.entryUrl("source")).not.toBeNull();

  const again = await host.post("install", { source });
  expect(again.status).toBe(500);
  expect(await again.json()).toMatchObject({
    reason: "plugin_operation_failed",
    detail: expect.stringContaining("already exists"),
  });

  expect((await host.post("toggle", { pluginId: "source", enabled: false })).status).toBe(200);
  expect(await host.entryUrl("source")).toBeNull();
  expect((await host.post("uninstall", { pluginId: "source" })).status).toBe(200);
  expect((await host.list()).plugins.map((plugin) => plugin.manifest.id)).toEqual([
    "notes",
    "tool",
  ]);
});

it("keeps a sidecar's command and environment on the host", async () => {
  const host = await fixture();
  const text = await (await host.request("/api/m3-plugins")).text();
  expect(text).toContain('"tool"');
  expect(text).not.toContain("plugin-env-secret");
  expect(text).not.toContain("server.mjs");
});

it("serves a frame from its own URL, without a credential and without the origin's powers", async () => {
  const host = await fixture();
  const url = await host.entryUrl("notes");
  // Listing again must not reload an open frame.
  expect(await host.entryUrl("notes")).toBe(url);
  host.client.scopes = null;

  const page = await host.request(url!, { headers: { origin: "null" } });
  expect(page.status).toBe(200);
  expect(await page.text()).toBe("<h1>notes</h1>");
  expect(page.headers.get("content-security-policy")).toBe("sandbox allow-scripts allow-forms");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.headers.get("set-cookie")).toBeNull();
  // An opaque origin loads its own module scripts and data cross-origin.
  expect(page.headers.get("access-control-allow-origin")).toBe("*");
  expect((await host.request("/api/m3-plugins/sdk.js")).status).toBe(200);
});

it("reaches a sidecar through the environment, without passing on the user's credentials", async () => {
  const host = await fixture();
  const url = await host.entryUrl("tool");
  const base = url!.slice(0, url!.indexOf("?"));
  const response = await host.request(`${base}save/item?draft=1`, {
    method: "POST",
    headers: {
      authorization: "Bearer user-token",
      cookie: "t3_session=user-cookie",
      "content-type": "text/plain",
    },
    body: "hello",
  });
  const seen = (await response.json()) as Record<string, unknown>;
  expect(seen).toMatchObject({ method: "POST", url: "/save/item?draft=1", body: "hello" });
  expect(JSON.stringify(seen)).not.toMatch(/user-token|user-cookie/);
  expect(response.headers.get("content-security-policy")).toContain("sandbox");
});

it("limits a frame's URL to its plugin, while its session lasts and the plugin is on", async () => {
  const host = await fixture();
  const url = (await host.entryUrl("notes"))!;
  const base = url.slice(0, url.lastIndexOf("/") + 1);
  const status = async (path: string, init?: RequestInit) =>
    (await host.request(path, init)).status;

  expect(await status(`${base}plugin.json`)).toBe(200);
  expect(await status(`${base}..%2ftool%2fplugin.json`)).toBe(404);
  expect(await status(`${base}linked.txt`)).toBe(404);
  expect(await status(`${base}index.html`, { method: "POST" })).toBe(405);
  expect(await status("/api/m3-plugins/frame/notes/index.html")).toBe(404);
  // The paths that took the user's cookie are gone.
  expect(await status("/api/m3-plugins/static/notes/index.html")).toBe(404);
  expect(await status("/api/m3-plugins/sidecar/tool/")).toBe(404);

  await host.post("toggle", { pluginId: "notes", enabled: false });
  expect(await status(url)).toBe(404);
  await host.post("toggle", { pluginId: "notes", enabled: true });
  expect(await status(url)).toBe(200);

  host.client.sessionId = AuthSessionId.make("session-2");
  const other = (await host.entryUrl("notes"))!;
  expect(other).not.toBe(url);
  host.revoked.add("session-1");
  expect(await status(url)).toBe(404);
  expect(await status(other)).toBe(200);
});

it.each([
  ".settings",
  "%2esettings",
  "x%2f.settings",
  "x%5c.settings",
  "alias.txt",
  "node_modules/.store/a.js",
  "node_modules/%2estore%2fa.js",
])("does not serve a file whose name starts with a dot: %s", async (name) => {
  const host = await fixture();
  const url = (await host.entryUrl("notes"))!;
  const base = url.slice(0, url.lastIndexOf("/") + 1);
  const response = await host.request(`${base}${name}`);
  expect(response.status).toBe(404);
  expect(await response.text()).not.toContain("hidden");
});

it("does not start other plugins' sidecars when a frame loads", async () => {
  const host = await fixture();
  const starts = async () =>
    (await NodeFSP.readFile(NodePath.join(host.tool, "starts.txt"), "utf8")).split("\n").length - 1;
  const notes = (await host.entryUrl("notes"))!;
  const tool = (await host.entryUrl("tool"))!;
  const base = tool.slice(0, tool.indexOf("?"));
  expect((await host.request(`${base}stop`)).status).toBe(502);
  expect((await host.request(notes)).status).toBe(200);
  expect(await starts()).toBe(1);
  // Its own frame starts it again, once. Until the host sees the exit, requests go to the old port.
  await vi.waitFor(async () => {
    const again = await Promise.all([host.request(tool), host.request(tool)]);
    expect(again.map((response) => response.status)).toEqual([200, 200]);
  }, 10_000);
  expect(await starts()).toBe(2);
});

it("keeps a sidecar's redirects inside its frame", async () => {
  const host = await fixture();
  const url = (await host.entryUrl("tool"))!;
  const base = url.slice(0, url.indexOf("?"));
  const redirect = (to: string) => host.request(`${base}a/b?redirect=${encodeURIComponent(to)}`);

  const inside = await redirect("../login?next=1");
  expect(inside.status).toBe(302);
  expect(inside.headers.get("location")).toBe(`${base}login?next=1`);
  const { port } = new URL(
    `http://${((await (await host.request(url)).json()) as { headers: { host: string } }).headers.host}`,
  );
  expect((await redirect(`http://127.0.0.1:${port}/home`)).headers.get("location")).toBe(
    `${base}home`,
  );

  const other = NodeHttp.createServer((_request, response) =>
    response.end("another server's page"),
  );
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  disposers.push(async () => void other.close());
  const outside = await redirect(
    `http://127.0.0.1:${(other.address() as NodeNet.AddressInfo).port}/`,
  );
  expect(outside.status).toBe(502);
  expect(outside.headers.get("location")).toBeNull();
  expect(await outside.text()).not.toContain("another server's page");
  expect((await redirect("https://example.test/")).status).toBe(502);
});

it("forgets the frames of a session that ended", async () => {
  const host = await fixture();
  const url = (await host.entryUrl("notes"))!;
  host.revoked.add("session-1");
  host.client.sessionId = AuthSessionId.make("session-2");
  await host.entryUrl("notes");
  // Only a frame that is gone stays closed when the session would be accepted again.
  host.revoked.clear();
  expect((await host.request(url)).status).toBe(404);
});

it("keeps a frame's credential out of traces", async () => {
  const host = await fixture();
  const url = (await host.entryUrl("notes"))!;
  const token = url.split("/")[4]!;
  expect((await host.request(url)).status).toBe(200);
  const attributes = host.spans.flatMap((span) => [...span.attributes.values()].map(String));
  expect(attributes.some((value) => value.includes("/api/m3-plugins/frame/"))).toBe(true);
  expect(attributes.filter((value) => value.includes(token))).toEqual([]);
});

it("does not repeat an address's credentials when an install fails", async () => {
  const host = await fixture();
  // A path with an address in it: the error names it, with this system's separators.
  const source = `${host.baseDir}/https://user:secret@example.test/a`;
  const response = await host.post("install", { source });
  expect(response.status).toBe(500);
  const text = await response.text();
  expect(text).toContain("example.test");
  expect(text).not.toContain("secret");

  const address = await host.post("install", { source: "ftp://user:secret@example.test/a" });
  expect(address.status).toBe(500);
  expect(await address.text()).toContain("Use a local path");
});

it("passes a frame's body on up to the limit and answers 413 past it", async () => {
  const host = await fixture();
  const url = await host.entryUrl("tool");
  const post = (bytes: number) =>
    host.request(`${url}echo`, { method: "POST", body: new Uint8Array(bytes).fill(120) });
  const largest = await post(M3PluginRoute.FRAME_MAX_BODY_BYTES);
  expect(largest.status).toBe(200);
  expect(((await largest.json()) as { body: string }).body).toHaveLength(
    M3PluginRoute.FRAME_MAX_BODY_BYTES,
  );
  expect((await post(M3PluginRoute.FRAME_MAX_BODY_BYTES + 1)).status).toBe(413);
});
