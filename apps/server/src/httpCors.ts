import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";
import { APP_DEV_URL_SCHEME, APP_URL_SCHEME } from "@t3tools/shared/appIdentity";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "dpop",
  "if-none-match",
  "if-modified-since",
  "range",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag", "content-encoding"] as const;

// This build's desktop, plus T3 Code and M3 Code desktops connecting to this server.
export const DESKTOP_RENDERER_ORIGINS = [
  `${APP_URL_SCHEME}://app`,
  `${APP_DEV_URL_SCHEME}://app`,
  "t3code://app",
  "t3code-dev://app",
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
