import { DESKTOP_READINESS_PROOF_PATH } from "@t3tools/shared/desktopReadinessProof";
import { REMOTE_TRANSPORT_NOT_ALLOWED_CODE } from "@t3tools/shared/remoteTransport";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import { WEBHOOK_ROUTE_PREFIX } from "../scheduledTasks/ScheduledTaskService.ts";
import { HTTP_ROUTER_CONFIG } from "../httpRouterConfig.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  classifyRequestTransport,
  isPrivateTransport,
  isSameAddressRequest,
  transportAllowedByPolicy,
} from "./transportSecurity.ts";

// Matched on the raw URL, so any other spelling of these paths is held to the policy. The lengths
// are the router's, so what matches here always reaches the webhook route.
const PARAM = `[^/?#;]{1,${HTTP_ROUTER_CONFIG.maxParamLength}}`;
const WEBHOOK_URL_PATTERN = new RegExp(`^${WEBHOOK_ROUTE_PREFIX}/${PARAM}/${PARAM}(?:\\?|$)`);

/** The routes that answer on every transport. Keep docs/user/encrypted-remote-control.md in step. */
const answersOnEveryTransport = ({ url }: HttpServerRequest.HttpServerRequest): boolean =>
  // Senders such as GitHub are always outside; the URL's token and the task's signature admit them.
  WEBHOOK_URL_PATTERN.test(url) ||
  // The desktop app starts a WSL backend over its distro address. It answers only that launch's
  // secret, and without it the app would restart the backend forever.
  url.split("?", 1)[0] === DESKTOP_READINESS_PROOF_PATH;

/**
 * Holds every request, WebSocket upgrades included, to the host's `remoteTransportPolicy` before a
 * route is looked up. Global, so a new route needs nothing of its own.
 */
export const layer = HttpRouter.middleware(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const server = yield* HttpServer.HttpServer;
    return (httpEffect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
        const transport = classifyRequestTransport(request);
        // Allowed under every policy, so this machine's own clients never depend on the settings.
        if (
          isPrivateTransport(transport) ||
          isSameAddressRequest(request, server.address) ||
          answersOnEveryTransport(request)
        ) {
          return httpEffect;
        }
        return settings.getSettings.pipe(
          Effect.orDie,
          Effect.flatMap(({ remoteTransportPolicy }) =>
            transportAllowedByPolicy(transport, remoteTransportPolicy)
              ? httpEffect
              : Effect.succeed(
                  HttpServerResponse.jsonUnsafe(
                    {
                      code: REMOTE_TRANSPORT_NOT_ALLOWED_CODE,
                      message:
                        "This host only accepts remote connections over private end-to-end-encrypted transports (Tailscale or SSH). Connect over one of those, or change the policy on the host.",
                      transport,
                    },
                    { status: 403, headers: { "cache-control": "no-store" } },
                  ),
                ),
          ),
        );
      });
  }),
  { global: true },
);
