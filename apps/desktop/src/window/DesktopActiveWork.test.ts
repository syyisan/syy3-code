import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import type * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import type * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopActiveWork from "./DesktopActiveWork.ts";

function makeInstance(input: {
  readonly id: DesktopBackendPool.BackendInstanceId;
  readonly ready: boolean;
  readonly httpBaseUrl: string;
  readonly desktopBootstrapToken?: string;
}): DesktopBackendPool.DesktopBackendInstance {
  const config: DesktopBackendManager.DesktopBackendStartConfig = {
    executablePath: "node",
    entryPath: "server.js",
    cwd: "/",
    args: [],
    env: {},
    extendEnv: true,
    bootstrap: {
      mode: "desktop",
      noBrowser: true,
      port: Number(new URL(input.httpBaseUrl).port),
      t3Home: "/tmp",
      host: "127.0.0.1",
      desktopBootstrapToken: input.desktopBootstrapToken ?? "test-bootstrap-token",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    },
    bootstrapDelivery: "fd3",
    httpBaseUrl: new URL(input.httpBaseUrl),
    captureOutput: false,
    preflightFailure: Option.none(),
  };
  return {
    id: input.id,
    label: Effect.succeed(input.id),
    start: Effect.void,
    stop: () => Effect.void,
    currentConfig: Effect.succeedSome(config),
    snapshot: Effect.succeed({
      desiredRunning: input.ready,
      ready: input.ready,
      activePid: Option.none(),
      restartAttempt: 0,
      restartScheduled: false,
    }),
    waitForReady: () => Effect.succeed(input.ready),
  };
}

describe("DesktopActiveWork", () => {
  it.effect(
    "aggregates active runs, workflows, and pending scheduled tasks across ready backends and skips unready ones",
    () =>
      Effect.gen(function* () {
        const primary = makeInstance({
          id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
          ready: true,
          httpBaseUrl: "http://127.0.0.1:3773",
          desktopBootstrapToken: "primary-bootstrap",
        });
        const wsl = makeInstance({
          id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
          ready: true,
          httpBaseUrl: "http://127.0.0.1:3774",
          desktopBootstrapToken: "wsl-bootstrap",
        });
        const starting = makeInstance({
          id: DesktopBackendPool.BackendInstanceId("wsl:Debian"),
          ready: false,
          httpBaseUrl: "http://127.0.0.1:3775",
          desktopBootstrapToken: "debian-bootstrap",
        });

        let wslTokenCalls = 0;
        const httpClientLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              if (url.pathname === "/oauth/token" && url.port === "3774") {
                wslTokenCalls += 1;
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      access_token: `wsl-token-${wslTokenCalls}`,
                      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                      token_type: "Bearer",
                      expires_in: 3600,
                      scope: "orchestration:read",
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
              if (url.pathname === "/api/orchestration/active-work" && url.port === "3773") {
                assert.equal(request.headers.authorization, "Bearer primary-token");
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      activeRuns: 2,
                      activeWorkflows: 0,
                      pendingScheduledTasks: 1,
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
              if (url.pathname === "/api/orchestration/active-work" && url.port === "3774") {
                assert.equal(request.headers.authorization, "Bearer wsl-token-1");
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({
                      activeRuns: 0,
                      activeWorkflows: 1,
                      pendingScheduledTasks: 3,
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                );
              }
              throw new Error(`Unexpected request: ${request.url}`);
            }),
          ),
        );

        const pool: DesktopBackendPool.DesktopBackendPool["Service"] = {
          get: () => Effect.succeedNone,
          list: Effect.succeed([primary, wsl, starting]),
          primary: Effect.succeed(primary),
          register: () => Effect.die("unexpected register"),
          unregister: () => Effect.die("unexpected unregister"),
        };
        const localAuth: DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth["Service"] = {
          getBearerToken: Effect.succeed("primary-token"),
          forgetBearerToken: () => Effect.void,
        };

        const checker = yield* DesktopActiveWork.makeBackendPoolActiveWorkChecker({
          pool,
          localAuth,
        }).pipe(Effect.provide(Layer.merge(httpClientLayer, NodeCrypto.layer)));

        assert.deepEqual(yield* checker, {
          activeRuns: 2,
          activeWorkflows: 1,
          pendingScheduledTasks: 4,
        });
        // Second check reuses the cached WSL bearer token.
        assert.deepEqual(yield* checker, {
          activeRuns: 2,
          activeWorkflows: 1,
          pendingScheduledTasks: 4,
        });
        assert.equal(wslTokenCalls, 1);
      }),
  );

  it.effect("fails open to empty counts when a backend errors", () =>
    Effect.gen(function* () {
      const primary = makeInstance({
        id: DesktopBackendPool.BackendInstanceId(PRIMARY_LOCAL_ENVIRONMENT_ID),
        ready: true,
        httpBaseUrl: "http://127.0.0.1:3773",
      });
      const httpClientLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 500 }))),
        ),
      );
      const pool: DesktopBackendPool.DesktopBackendPool["Service"] = {
        get: () => Effect.succeedNone,
        list: Effect.succeed([primary]),
        primary: Effect.succeed(primary),
        register: () => Effect.die("unexpected register"),
        unregister: () => Effect.die("unexpected unregister"),
      };
      const localAuth: DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth["Service"] = {
        getBearerToken: Effect.succeed("primary-token"),
        forgetBearerToken: () => Effect.void,
      };

      const checker = yield* DesktopActiveWork.makeBackendPoolActiveWorkChecker({
        pool,
        localAuth,
      }).pipe(Effect.provide(Layer.merge(httpClientLayer, NodeCrypto.layer)));

      assert.deepEqual(yield* checker, DesktopActiveWork.EMPTY_ACTIVE_WORK);
    }),
  );
});
