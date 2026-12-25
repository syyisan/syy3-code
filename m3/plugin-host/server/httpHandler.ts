// @effect-diagnostics globalFetch:off -- standalone M3 plugin host proxies requests to local sidecar servers over loopback HTTP.
import { M3_PLUGIN_SDK_SOURCE } from "../sdk/m3-plugin-sdk.ts";
import { PluginHostManager } from "./PluginHostManager.ts";

export interface M3PluginHttpRequest {
  readonly method: string;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
  readonly readBytes: () => Promise<Uint8Array>;
}

export interface M3PluginHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | string;
}

function jsonResponse(body: unknown, status = 200): M3PluginHttpResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
    body: JSON.stringify(body),
  };
}

function errorResponse(message: string, status = 400): M3PluginHttpResponse {
  return jsonResponse({ ok: false, error: message }, status);
}

async function proxyToSidecar(
  manager: PluginHostManager,
  pluginId: string,
  subPath: string,
  search: string,
  request: M3PluginHttpRequest,
): Promise<M3PluginHttpResponse> {
  const port = manager.getSidecarPort(pluginId);
  if (port === null) {
    return errorResponse(`Sidecar for plugin "${pluginId}" is not running.`, 503);
  }

  const targetUrl = `http://127.0.0.1:${port}/${subPath.replace(/^\/+/, "")}${search}`;
  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody ? await request.readBytes() : undefined;
  const contentType = request.headers["content-type"];
  const accept = request.headers["accept"];

  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers: {
        ...(typeof contentType === "string" ? { "content-type": contentType } : {}),
        accept: typeof accept === "string" ? accept : "*/*",
      },
      ...(body !== undefined ? { body } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    return {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store",
      },
      body: bytes,
    };
  } catch (err) {
    return errorResponse(
      `Sidecar proxy error: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }
}

export const M3_PLUGIN_SDK_RESPONSE: M3PluginHttpResponse = {
  status: 200,
  headers: {
    "content-type": "application/javascript; charset=utf-8",
    "cache-control": "no-store",
  },
  body: M3_PLUGIN_SDK_SOURCE,
};

/** Serves one enabled plugin's own files, or passes the request to its sidecar. */
export async function serveM3PluginFrame(
  manager: PluginHostManager,
  pluginId: string,
  /** What follows the plugin's base path, still percent-encoded, with its query. */
  target: string,
  request: M3PluginHttpRequest,
): Promise<M3PluginHttpResponse> {
  const parsedUrl = new URL(`http://localhost/${target.replace(/^\/+/, "")}`);
  const path = parsedUrl.pathname.slice(1);
  const plugin = (await manager.list()).plugins.find((entry) => entry.manifest.id === pluginId);
  if (!plugin?.enabled) return errorResponse("Plugin asset not found.", 404);
  if (plugin.manifest.runtime.type === "sidecar") {
    return proxyToSidecar(manager, pluginId, path, parsedUrl.search, request);
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse("Method not allowed.", 405);
  }
  let assetPath: string;
  try {
    assetPath = decodeURIComponent(path);
  } catch {
    return errorResponse("Plugin asset not found.", 404);
  }
  const asset = await manager.resolveStaticAsset(pluginId, assetPath);
  if (!asset) return errorResponse("Plugin asset not found.", 404);
  return {
    status: 200,
    headers: { "content-type": asset.contentType, "cache-control": "no-store" },
    body: asset.bytes,
  };
}
