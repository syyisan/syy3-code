import {
  AuthEnvironmentMaintainScope,
  type AuthSessionId,
  EnvironmentHttpApi,
  type EnvironmentPlugin,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import type { M3PluginRecord } from "../../../m3/plugin-host/manifest.ts";
import {
  M3_PLUGIN_SDK_RESPONSE,
  type M3PluginHttpResponse,
  serveM3PluginFrame,
} from "../../../m3/plugin-host/server/httpHandler.ts";
import {
  PluginHostManager,
  withoutUrlCredentials,
} from "../../../m3/plugin-host/server/PluginHostManager.ts";
import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "./auth/http.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { readBodyWithin } from "./boundedBody.ts";
import * as ServerConfig from "./config.ts";
import { M3_PLUGIN_FRAME_ROUTE_PREFIX } from "./m3PluginFramePath.ts";

interface PluginFrame {
  readonly sessionId: AuthSessionId;
  readonly pluginId: string;
}

/**
 * The plugin host, and the credentials that let a frame load one plugin. A frame's navigation
 * cannot send the client's authorization, and a plugin must not get the client's own.
 */
export class M3PluginHost extends Context.Service<
  M3PluginHost,
  {
    readonly manager: PluginHostManager;
    /** The same token for the same session and plugin, so listing again does not reload a frame. */
    readonly frameToken: (frame: PluginFrame) => Effect.Effect<string>;
    /** The frame a token is for, while the session it was given to lasts. */
    readonly resolveFrame: (token: string) => Effect.Effect<PluginFrame | undefined>;
  }
>()("t3/m3PluginRoute/M3PluginHost") {}

export const layer = Layer.effect(
  M3PluginHost,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const random = yield* SecureRandom.SecureRandom;
    const sessions = yield* SessionStore.SessionStore;
    const platform = yield* HostProcess.Platform;
    const manager = yield* Effect.acquireRelease(
      Effect.sync(() => new PluginHostManager({ m3HomeDir: config.baseDir, platform })),
      (host) => Effect.promise(() => host.shutdown()),
    );
    const frames = new Map<string, PluginFrame>();
    const tokens = new Map<string, string>();
    const keyOf = (frame: PluginFrame) => `${frame.sessionId}\n${frame.pluginId}`;
    const forgetSession = (sessionId: AuthSessionId) => {
      for (const [token, frame] of frames) {
        if (frame.sessionId !== sessionId) continue;
        frames.delete(token);
        tokens.delete(keyOf(frame));
      }
    };
    const isActive = Effect.fnUntraced(function* (sessionId: AuthSessionId) {
      return yield* sessions.verifyActive(sessionId).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.sync(() => {
            // A failed read says nothing about the session, so its frames may still come back.
            if (error._tag !== "SessionCredentialVerificationError") forgetSession(sessionId);
            return false;
          }),
        ),
      );
    });
    return M3PluginHost.of({
      manager,
      frameToken: Effect.fnUntraced(function* (frame) {
        const key = keyOf(frame);
        if (!tokens.has(key)) {
          // Rare enough to look for sessions that ended without asking for a frame again.
          const others = new Set([...frames.values()].map((other) => other.sessionId));
          others.delete(frame.sessionId);
          yield* Effect.forEach(others, isActive, { discard: true });
        }
        const bytes = yield* random.randomBytes(32).pipe(Effect.orDie);
        const existing = tokens.get(key);
        if (existing !== undefined) return existing;
        const token = Buffer.from(bytes).toString("base64url");
        tokens.set(key, token);
        frames.set(token, frame);
        return token;
      }),
      resolveFrame: Effect.fnUntraced(function* (token) {
        const frame = frames.get(token);
        return frame !== undefined && (yield* isActive(frame.sessionId)) ? frame : undefined;
      }),
    });
  }),
);

const runPluginOperation = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    // A git message can repeat the URL it was given, with the credentials in it.
    catch: (cause) => withoutUrlCredentials(cause instanceof Error ? cause.message : String(cause)),
  }).pipe(
    Effect.catch((detail) => failEnvironmentInternal("plugin_operation_failed", undefined, detail)),
  );

export const layerHttpApi = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "plugins",
  Effect.fnUntraced(function* (handlers) {
    const host = yield* M3PluginHost;

    const toWire = Effect.fnUntraced(function* (sessionId: AuthSessionId, plugin: M3PluginRecord) {
      const { manifest, enabled, status, entryPath, sidecarPort, errorMessage } = plugin;
      const entryUrl =
        entryPath === null
          ? null
          : `${M3_PLUGIN_FRAME_ROUTE_PREFIX}/${yield* host.frameToken({ sessionId, pluginId: manifest.id })}/${entryPath}`;
      return {
        manifest,
        enabled,
        status,
        entryUrl,
        sidecarPort,
        errorMessage,
      } satisfies EnvironmentPlugin;
    });

    return handlers
      .handle(
        "list",
        Effect.fn("environment.plugins.list")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const session = yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          const listed = yield* runPluginOperation(() => host.manager.list());
          return {
            pluginsDir: listed.pluginsDir,
            plugins: yield* Effect.forEach(listed.plugins, (plugin) =>
              toWire(session.sessionId, plugin),
            ),
          };
        }),
      )
      .handle(
        "install",
        Effect.fn("environment.plugins.install")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          const { source, id, link } = args.payload;
          yield* runPluginOperation(() =>
            host.manager.install({
              source,
              ...(id === undefined ? {} : { id }),
              ...(link === undefined ? {} : { link }),
            }),
          );
          return { ok: true };
        }),
      )
      .handle(
        "toggle",
        Effect.fn("environment.plugins.toggle")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          const { pluginId, enabled } = args.payload;
          yield* runPluginOperation(() => host.manager.setEnabled(pluginId, enabled));
          return { ok: true };
        }),
      )
      .handle(
        "uninstall",
        Effect.fn("environment.plugins.uninstall")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          yield* runPluginOperation(() => host.manager.uninstall(args.payload.pluginId));
          return { ok: true };
        }),
      )
      .handle(
        "reload",
        Effect.fn("environment.plugins.reload")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthEnvironmentMaintainScope);
          yield* runPluginOperation(() => host.manager.reload());
          return { ok: true };
        }),
      );
  }),
);

const respond = (
  response: M3PluginHttpResponse,
  headers: Readonly<Record<string, string>> = { "x-content-type-options": "nosniff" },
) =>
  HttpServerResponse.uint8Array(
    typeof response.body === "string" ? new TextEncoder().encode(response.body) : response.body,
    { status: response.status, headers: { ...response.headers, ...headers } },
  );

// The sandbox gives the page an opaque origin even when it is opened outside its frame, so it can
// never read this origin's cookies or call its API as the user.
const FRAME_RESPONSE_HEADERS = {
  "content-security-policy": "sandbox allow-scripts allow-forms",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** Room for the largest file a message can carry, with the form or base64 a page may wrap it in. */
export const FRAME_MAX_BODY_BYTES = 72 * 1024 * 1024;

const frameRoute = Effect.gen(function* () {
  const host = yield* M3PluginHost;
  return HttpRouter.add(
    "*",
    `${M3_PLUGIN_FRAME_ROUTE_PREFIX}/*`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const [, token = "", target = ""] =
        /^\/([^/?]+)\/?(.*)$/s.exec(request.url.slice(M3_PLUGIN_FRAME_ROUTE_PREFIX.length)) ?? [];
      const frame = yield* host.resolveFrame(token);
      if (frame === undefined) return HttpServerResponse.empty({ status: 404 });

      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const read = hasBody
        ? yield* readBodyWithin(request, FRAME_MAX_BODY_BYTES).pipe(
            Effect.orElseSucceed(() => new ArrayBuffer(0)),
          )
        : new ArrayBuffer(0);
      if (HttpServerResponse.isHttpServerResponse(read)) return read;
      const body = new Uint8Array(read);
      const response = yield* Effect.promise(() =>
        serveM3PluginFrame(
          host.manager,
          frame.pluginId,
          `${M3_PLUGIN_FRAME_ROUTE_PREFIX}/${token}/`,
          target,
          {
            method: request.method,
            headers: request.headers,
            readBytes: async () => body,
          },
        ),
      );
      return respond(response, FRAME_RESPONSE_HEADERS);
    }),
    { redactedParams: ["*"] },
  );
});

export const routeLayer = Layer.merge(
  Layer.unwrap(frameRoute),
  // The same script for everyone, so a plugin's frame can load it without a credential.
  HttpRouter.add("GET", "/api/m3-plugins/sdk.js", Effect.succeed(respond(M3_PLUGIN_SDK_RESPONSE))),
);
