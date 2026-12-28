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

/** Where a sidecar's redirect leads inside its frame, or null when it leaves the sidecar. */
function frameRedirect(location: string, from: string, basePath: string): string | null {
  if (!URL.canParse(location, from)) return null;
  const target = new URL(location, from);
  const sidecar = new URL(from);
  const isSidecar =
    target.protocol === "http:" &&
    target.port === sidecar.port &&
    (target.hostname === sidecar.hostname || target.hostname === "localhost");
  return isSidecar ? `${basePath}${target.pathname.slice(1)}${target.search}${target.hash}` : null;
}

async function proxyToSidecar(
  port: number | null,
  pluginId: string,
  basePath: string,
  subPath: string,
  search: string,
  request: M3PluginHttpRequest,
): Promise<M3PluginHttpResponse> {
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
      // Followed here, a redirect would return another local server's pages as the plugin's own.
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const location = upstream.headers.get("location");
    const isRedirect = [301, 302, 303, 307, 308].includes(upstream.status) && location !== null;
    const redirect = isRedirect ? frameRedirect(location, targetUrl, basePath) : null;
    if (isRedirect && redirect === null) {
      await upstream.body?.cancel();
      return errorResponse("The sidecar redirected outside its plugin.", 502);
    }
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    return {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "no-store",
        ...(redirect === null ? {} : { location: redirect }),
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
  /** The frame's own path on this server, ending in a slash. */
  basePath: string,
  /** What follows the plugin's base path, still percent-encoded, with its query. */
  target: string,
  request: M3PluginHttpRequest,
): Promise<M3PluginHttpResponse> {
  const parsedUrl = new URL(`http://localhost/${target.replace(/^\/+/, "")}`);
  const path = parsedUrl.pathname.slice(1);
  const plugin = await manager.findEnabled(pluginId);
  if (plugin === undefined) return errorResponse("Plugin asset not found.", 404);
  if (plugin.manifest.runtime.type === "sidecar") {
    const port = await manager.sidecarPortOf(plugin);
    return proxyToSidecar(port, pluginId, basePath, path, parsedUrl.search, request);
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
