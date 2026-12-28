import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import type { RemoteTransportPolicy } from "@t3tools/contracts";
import { DESKTOP_READINESS_PROOF_PATH } from "@t3tools/shared/desktopReadinessProof";
import { isRemoteTransportRefusal } from "@t3tools/shared/remoteTransport";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpRouter, HttpServerResponse } from "effect/http";

import * as ServerSettings from "../serverSettings.ts";
import * as TransportPolicy from "./transportPolicy.ts";

const TUNNEL = { "cf-ray": "8f1b" };

/** A server whose every GET answers "route", reached over loopback. */
const withServer = Effect.fn("test.transportPolicy.withServer")(function* (
  remoteTransportPolicy: RemoteTransportPolicy,
) {
  const settings = yield* Layer.build(ServerSettings.layerTest({ remoteTransportPolicy }));
  const routes = HttpRouter.add("GET", "/*", Effect.succeed(HttpServerResponse.text("route")));
  yield* HttpRouter.serve(
    routes.pipe(
      Layer.provide(TransportPolicy.layer.pipe(Layer.provide(Layer.succeedContext(settings)))),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);
  const client = yield* HttpClient.HttpClient;
  return {
    get: (path: string, headers: Record<string, string> = {}) => client.get(path, { headers }),
    post: (path: string, headers: Record<string, string> = {}) => client.post(path, { headers }),
    settings: yield* ServerSettings.ServerSettingsService.pipe(Effect.provide(settings)),
  };
});

const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));

it.effect("answers a refused transport the same way with or without a matching route", () =>
  Effect.gen(function* () {
    const { get, post } = yield* withServer("private-e2ee-only");
    for (const response of [yield* get("/page", TUNNEL), yield* post("/no-route", TUNNEL)]) {
      expect(response.status).toBe(403);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = yield* response.json;
      expect(isRemoteTransportRefusal(response.status, body)).toBe(true);
      expect(body).toMatchObject({ transport: "tunnel" });
    }
    const lan = yield* get("/page", { "x-forwarded-for": "203.0.113.9" });
    expect(lan.status).toBe(403);
    expect(yield* lan.json).toMatchObject({ transport: "lan-or-proxy" });
  }).pipe(provide),
);

it.effect("passes this machine and Tailscale", () =>
  Effect.gen(function* () {
    const { get } = yield* withServer("private-e2ee-only");
    expect((yield* get("/page")).status).toBe(200);
    expect((yield* get("/page", { "x-forwarded-for": "100.72.10.4" })).status).toBe(200);
  }).pipe(provide),
);

it.effect("passes every transport while the setting is off, and follows a change", () =>
  Effect.gen(function* () {
    const { get, post, settings } = yield* withServer("any");
    expect((yield* get("/page", TUNNEL)).status).toBe(200);
    expect((yield* post("/no-route", TUNNEL)).status).toBe(404);
    yield* settings.updateSettings({ remoteTransportPolicy: "private-e2ee-only" });
    expect((yield* get("/page", TUNNEL)).status).toBe(403);
    yield* settings.updateSettings({ remoteTransportPolicy: "any" });
    expect((yield* get("/page", TUNNEL)).status).toBe(200);
  }).pipe(provide),
);

it.effect.each([
  ["/api/hooks/task-1/token", 200],
  ["/api/hooks/task-1/token?source=ci", 200],
  [`/api/hooks/task-1/${"x".repeat(512)}`, 200],
  [`/api/hooks/task-1/${"x".repeat(513)}`, 403],
  [`/api/hooks/${"x".repeat(513)}/token`, 403],
  ["/api/hooks/task-1", 403],
  ["/api/hooks/task-1/token/more", 403],
  ["/api/hooks//token", 403],
  ["//api/hooks/task-1/token", 403],
  ["/api/hooks/task-1/token;x", 403],
  [DESKTOP_READINESS_PROOF_PATH, 200],
  [`${DESKTOP_READINESS_PROOF_PATH}?nonce=1`, 200],
  [`${DESKTOP_READINESS_PROOF_PATH}/more`, 403],
  ["/.well-known/t3/environment", 403],
] as const)("answers %s from a tunnel with %i", ([path, status]) =>
  Effect.gen(function* () {
    const { get } = yield* withServer("private-e2ee-only");
    expect((yield* get(path, TUNNEL)).status).toBe(status);
  }).pipe(provide),
);
