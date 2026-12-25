import type { E2eeMode, RemoteTransportPolicy } from "@t3tools/contracts";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Option from "effect/Option";

import {
  isLocalLoopbackHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";

/**
 * How a request reached this server. SSH port-forwards present as loopback
 * traffic, so they count as `loopback`; the client labels them separately.
 */
export type RequestTransportKind = "loopback" | "tailscale" | "tunnel" | "lan-or-proxy";

const TUNNEL_HEADERS = ["cf-connecting-ip", "cf-ray"] as const;

/** Drops the port and brackets a proxy may add, and the IPv4-mapped prefix. */
const bareAddress = (value: string): string =>
  value
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^\[([^\]]*)\](?::\d+)?$/, "$1")
    .replace(/^([\d.]+):\d+$/, "$1")
    .replace(/^::ffff:/i, "");

/**
 * Every client address the proxies in front of this server reported. A `Forwarded` element that
 * names no client counts as an unknown address, so it never passes for this machine.
 */
const forwardedAddresses = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
): ReadonlyArray<string> => [
  ...(headers["x-forwarded-for"]?.split(",") ?? []).map(bareAddress),
  ...(headers["forwarded"]?.split(",") ?? []).map((element) =>
    bareAddress(/(?:^|;)\s*for=([^;]*)/i.exec(element)?.[1] ?? ""),
  ),
];

const isTailscaleAddress = (address: string): boolean =>
  isSharedAddressSpaceHost(address) || isTailnetHost(address);

/**
 * Classifies the request by transport origin. A loopback peer with forwarding
 * headers is a local proxy (Tailscale Serve, cloudflared): the clients it
 * forwards for decide the kind, so a tunnel through a local process is still
 * a tunnel. A sender can add entries of its own, so every one of them counts.
 */
export const classifyRequestTransport = (
  request: Pick<HttpServerRequest.HttpServerRequest, "remoteAddress" | "headers">,
): RequestTransportKind => {
  const headers = request.headers;
  for (const header of TUNNEL_HEADERS) {
    if (headers[header] !== undefined) return "tunnel";
  }
  const peer = Option.getOrUndefined(request.remoteAddress);
  if (peer === undefined) return "lan-or-proxy";
  const normalizedPeer = bareAddress(peer);
  if (isTailscaleAddress(normalizedPeer)) return "tailscale";
  if (isLocalLoopbackHost(normalizedPeer)) {
    const remote = forwardedAddresses(headers).filter((address) => !isLocalLoopbackHost(address));
    if (remote.length === 0) return "loopback";
    if (remote.every(isTailscaleAddress)) return "tailscale";
    return "lan-or-proxy";
  }
  return "lan-or-proxy";
};

/**
 * Whether both ends of the connection have the same address, as when this machine's own agents and
 * CLI reach a server bound to its LAN address. Never true for a request that names a proxy's client.
 */
export const isSameAddressRequest = (
  request: Pick<HttpServerRequest.HttpServerRequest, "remoteAddress" | "headers" | "source">,
): boolean => {
  const { headers, source } = request;
  if (
    [...TUNNEL_HEADERS, "x-forwarded-for", "forwarded"].some((name) => headers[name] !== undefined)
  ) {
    return false;
  }
  const peer = Option.getOrUndefined(request.remoteAddress);
  const local = (source as { readonly socket?: { readonly localAddress?: string } }).socket
    ?.localAddress;
  return peer !== undefined && local !== undefined && bareAddress(peer) === bareAddress(local);
};

/**
 * Whether a `require` host refuses to send conversation content outside E2EE. Only traffic from
 * this machine is exempt, which includes its desktop app, its CLI and SSH port-forwards.
 */
export const requiresE2ee = (kind: RequestTransportKind, mode: E2eeMode): boolean =>
  mode === "require" && kind !== "loopback";

/** Transports a `private-e2ee-only` server answers. */
export const isPrivateTransport = (kind: RequestTransportKind): boolean =>
  kind === "loopback" || kind === "tailscale";

export const transportAllowedByPolicy = (
  kind: RequestTransportKind,
  policy: RemoteTransportPolicy,
): boolean => policy === "any" || isPrivateTransport(kind);
