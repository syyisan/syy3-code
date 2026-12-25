// @effect-diagnostics nodeBuiltinImport:off -- the fixtures are plugin folders on disk, one with a Node sidecar.
import * as NodeFSP from "node:fs/promises";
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
import { HttpRouter } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { afterEach, expect, it } from "vite-plus/test";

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
createServer((request, response) => {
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
  await writePlugin("tool", {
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
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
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
  return { baseDir, client, entryUrl, list, post, request, revoked };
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
