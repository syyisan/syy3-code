// @effect-diagnostics nodeBuiltinImport:off -- Resolves the real entrypoint and sends a raw upgrade.
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentHttpApi, GUEST_ROUTE_PREFIX, SPEECH_STREAM_PATH } from "@t3tools/contracts";
import { DESKTOP_READINESS_PROOF_PATH } from "@t3tools/shared/desktopReadinessProof";
import * as NetService from "@t3tools/shared/Net";
import { isRemoteTransportRefusal } from "@t3tools/shared/remoteTransport";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpApi from "effect/http-api/HttpApi";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ASSET_ROUTE_PREFIX } from "./assets/AssetAccess.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "./assets/AttachmentUpload.ts";
import { DEVICE_HUB_ROUTE_PREFIX } from "./device/DeviceService.ts";
import { MCP_HTTP_PATH } from "./httpCors.ts";
import { HTTP_ROUTER_CONFIG } from "./httpRouterConfig.ts";
import { M3_PLUGIN_FRAME_ROUTE_PREFIX } from "./m3PluginFramePath.ts";
import { WEBHOOK_ROUTE_PREFIX } from "./scheduledTasks/ScheduledTaskService.ts";

const apiRoutes: Array<{ method: string; path: string }> = [];
HttpApi.reflect(EnvironmentHttpApi, {
  onGroup: () => {},
  onEndpoint: ({ endpoint }) =>
    apiRoutes.push({ method: endpoint.method, path: endpoint.path.replaceAll(/:\w+/g, "x") }),
});
const openRoutes = new Set([DESKTOP_READINESS_PROOF_PATH, `${WEBHOOK_ROUTE_PREFIX}/x/x`]);

const otherRoutes = [
  ["GET", "/"],
  ["GET", "/pair"],
  ["GET", "/no-such-route"],
  ["GET", `${ASSET_ROUTE_PREFIX}/x`],
  ["POST", `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/x`],
  ["POST", `${GUEST_ROUTE_PREFIX}/redeem`],
  ["GET", "/api/links/thread/x"],
  ["GET", "/api/preview-stream/x"],
  ["GET", `${DEVICE_HUB_ROUTE_PREFIX}/x`],
  ["GET", `${M3_PLUGIN_FRAME_ROUTE_PREFIX}/x/`],
  ["GET", "/api/m3-plugins/sdk.js"],
  ["POST", "/inference/x"],
  ["POST", MCP_HTTP_PATH],
  ["GET", DESKTOP_READINESS_PROOF_PATH],
].map(([method, path]) => ({ method: method!, path: path! }));

/** Sends one request as a tunnel would forward it, or as this machine does. */
const send = (
  port: number,
  { method, path }: { method: string; path: string },
  headers: Record<string, string>,
) =>
  Effect.promise(
    () =>
      new Promise<{ status: number; body: unknown }>((resolve, reject) => {
        // The server closes a socket after it refuses an upgrade, so none is reused.
        const agent = false;
        const request = NodeHttp.request({ host: "127.0.0.1", port, method, path, headers, agent });
        request.on("upgrade", (_response, socket) => {
          socket.destroy();
          resolve({ status: 101, body: undefined });
        });
        request.on("response", async (response) => {
          let text = "";
          for await (const chunk of response) text += chunk;
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {}
          resolve({ status: response.statusCode!, body });
        });
        request.on("error", reject);
        request.end();
      }),
  );

const TUNNEL = { "cf-ray": "8f1b" };
const UPGRADE = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
};

it.live("a server that takes only private transports holds each of its routes to that", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-transport-policy-" });
    yield* fs.makeDirectory(path.join(root, "home", "userdata"), { recursive: true });
    yield* fs.writeFileString(
      path.join(root, "home", "userdata", "settings.json"),
      JSON.stringify({ remoteTransportPolicy: "private-e2ee-only" }),
    );
    const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
    const child = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
      ChildProcess.make(
        process.execPath,
        [
          NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)),
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--base-dir",
          path.join(root, "home"),
        ],
        {
          cwd: root,
          env: {
            HOME: root,
            XDG_CACHE_HOME: path.join(root, "cache"),
            T3CODE_HOME: path.join(root, "home"),
            T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
          },
        },
      ),
    );
    const started = yield* Deferred.make<void>();
    let output = "";
    yield* child.all.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) => {
        output += text;
        return /^Token:\s*\S+/m.test(output) ? Deferred.succeed(started, undefined) : Effect.void;
      }),
      Effect.forkScoped,
    );
    yield* Effect.raceFirst(
      Deferred.await(started),
      child.exitCode.pipe(
        Effect.flatMap((code) => Effect.die(new Error(`The server exited (${code}): ${output}`))),
      ),
    );

    expect(apiRoutes.length).toBeGreaterThan(20);
    const answers = yield* Effect.forEach(
      [...apiRoutes, ...otherRoutes],
      (route) =>
        send(port, route, TUNNEL).pipe(
          Effect.map(({ status, body }) => ({
            route: `${route.method} ${route.path}`,
            open: openRoutes.has(route.path),
            refused: isRemoteTransportRefusal(status, body),
          })),
        ),
      { concurrency: 8 },
    );
    expect(answers.filter(({ open, refused }) => open === refused)).toEqual([]);
    expect(answers.filter(({ open }) => open).length).toBeGreaterThanOrEqual(2);

    const longest = "x".repeat(HTTP_ROUTER_CONFIG.maxParamLength);
    const webhook = (method: string, hookId: string, token: string) =>
      send(port, { method, path: `${WEBHOOK_ROUTE_PREFIX}/${hookId}/${token}` }, TUNNEL);
    // The webhook route's own answer, so the exemption leads to no other route.
    const unknownWebhook = yield* webhook("POST", "x", "x");
    expect(unknownWebhook).toEqual({ status: 404, body: { error: "hook_not_found" } });
    for (const method of ["GET", "POST", "PUT", "PATCH"]) {
      expect(yield* webhook(method, "x", longest), method).toEqual(unknownWebhook);
      expect(yield* webhook(method, longest, "x"), method).toEqual(unknownWebhook);
    }
    for (const method of ["GET", "HEAD", "POST", "DELETE"]) {
      expect((yield* webhook(method, "x", `${longest}x`)).status, method).toBe(403);
      expect((yield* webhook(method, `${longest}x`, "x")).status, method).toBe(403);
    }

    for (const socketPath of ["/ws", SPEECH_STREAM_PATH, "/api/preview/tunnel?port=1"]) {
      const route = { method: "GET", path: socketPath };
      const refused = yield* send(port, route, { ...UPGRADE, ...TUNNEL });
      expect(isRemoteTransportRefusal(refused.status, refused.body), socketPath).toBe(true);
      const local = yield* send(port, route, UPGRADE);
      expect(isRemoteTransportRefusal(local.status, local.body), socketPath).toBe(false);
    }
    const local = yield* send(port, { method: "GET", path: "/.well-known/t3/environment" }, {});
    expect(local.status).toBe(200);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, NetService.layer])),
);
